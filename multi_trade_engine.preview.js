/* Isolated multi-contract paper engine. Pure state transitions; no broker orders or network. */
(function(root){"use strict";
const RECEIVE_MAX=1000,TRADE_MAX=15000,FUTURE_TOLERANCE=2000;
function key(c){
 if(!c||!c.securityId||!c.expiry||!c.option||!c.strike||!c.index)throw Error("Verified contract is incomplete.");
 return [String(c.index).trim().toUpperCase().replace(/\s+/g," "),String(c.expiry),String(c.option).toUpperCase(),String(c.strike)].join("|");
}
function marketMinutesIST(ms){
 const parts=new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Kolkata",weekday:"short",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(new Date(ms));
 const v=Object.fromEntries(parts.map(p=>[p.type,p.value]));
 return {weekday:["Mon","Tue","Wed","Thu","Fri"].includes(v.weekday),minute:Number(v.hour)*60+Number(v.minute)};
}
function marketOpenIST(ms){const x=marketMinutesIST(ms);return x.weekday&&x.minute>=560&&x.minute<915;}
function fresh(t,tick,now){
 if(!t||!tick||!Number.isFinite(Number(tick.ltp))||Number(tick.ltp)<=0||String(tick.securityId)!==String(t.securityId)||tick.segment!==t.segment)return false;
 const received=new Date(tick.receivedAt).getTime(),tradeTime=Number(tick.tradeTime)*1000,receiveAge=now-received,tradeAge=now-tradeTime;
 return Number.isFinite(received)&&Number.isFinite(tradeTime)&&receiveAge>=-FUTURE_TOLERANCE&&receiveAge<=RECEIVE_MAX&&tradeAge>=-5000&&tradeAge<=TRADE_MAX;
}
function createTrade(input){
 if(!input||!input.contract)throw Error("CSV-verified contract required.");
 const c=input.contract,profile=input.profile==="PREMIUM"?"PREMIUM":"NON_PREMIUM",mode=input.mode==="ABOVE"?"ABOVE":"RANGE";
 const lots=Number(input.lots),lotSize=Number(c.lotSize),entryMin=Number(input.entryMin),entryMax=mode==="RANGE"?Number(input.entryMax):null;
 if(!Number.isInteger(lots)||lots<1||!Number.isInteger(lotSize)||lotSize<1)throw Error("Valid lots and official CSV lot size required.");
 if(profile==="PREMIUM"&&lots%4!==0)throw Error("Premium 50/25/25 exits require lots in multiples of 4.");
 if(!Number.isFinite(entryMin)||entryMin<=0||(mode==="RANGE"&&(!Number.isFinite(entryMax)||entryMax<entryMin)))throw Error("Entry trigger/range invalid.");
 const sl=profile==="PREMIUM"?Number(input.stopLoss):null,targets=profile==="PREMIUM"?(input.targets||[]).map(Number):[];
 if(profile==="PREMIUM"&&(!Number.isFinite(sl)||sl<=0||sl>=entryMin||targets.length!==3||targets.some((x,i)=>!Number.isFinite(x)||x<=(i?targets[i-1]:entryMin))))throw Error("Premium requires SL below entry and 3 increasing targets.");
 const qty=lots*lotSize;
 return {id:String(input.id||(Date.now().toString(36)+Math.random().toString(36).slice(2))),contractKey:key(c),index:c.index,expiry:c.expiry,option:c.option,strike:c.strike,securityId:String(c.securityId),segment:c.segment||(String(c.index).toUpperCase()==="SENSEX"?"BSE_FNO":"NSE_FNO"),lotSize,profile,sourceChannelId:input.sourceChannelId||null,mode,entryMin,entryMax,status:"WAITING",initialStopLoss:sl,sl,targets,trailingEnabled:profile==="NON_PREMIUM",trailingStartPoints:10,trailingGapPoints:10,highestLtp:null,trailingActive:false,totalQty:qty,remainingQty:qty,t1Qty:profile==="PREMIUM"?qty/2:0,t2Qty:profile==="PREMIUM"?qty/4:0,entryPrice:null,entryAt:null,realizedPnL:0,t1Done:false,t2Done:false,t3Done:false,exitEvents:[],createdAt:new Date().toISOString()};
}
function addTrade(list,trade,limits){
 const out=Array.isArray(list)?list.slice():[];
 if(out.some(t=>["WAITING","ACTIVE"].includes(t.status)&&t.contractKey===trade.contractKey))throw Error("Same contract already WAITING/ACTIVE.");
 if(out.some(t=>t.id===trade.id))throw Error("Trade ID already exists.");
 if(limits){
  const open=out.filter(t=>["WAITING","ACTIVE"].includes(t.status));
  if(Number.isFinite(limits.maxOpenTrades)&&open.length>=limits.maxOpenTrades)throw Error("Maximum open-trade limit reached.");
  const committed=open.reduce((n,t)=>n+Number(t.capitalCommitted||0),0);
  const addCapital=Number(trade.entryMax||trade.entryMin)*trade.totalQty;
  if(Number.isFinite(limits.maxCapital)&&committed+addCapital>limits.maxCapital)throw Error("Aggregate capital limit would be exceeded.");
  if(Number.isFinite(limits.maxDailyLoss)&&Number(limits.dailyRealizedPnL||0)<=-Math.abs(limits.maxDailyLoss))throw Error("Daily loss limit reached; new entries blocked.");
  trade.capitalCommitted=addCapital;
 }
 out.push(trade);return out;
}
function applyStopUpdate(trade,value,at){
 if(!trade||trade.profile!=="PREMIUM"||!["WAITING","ACTIVE"].includes(trade.status))throw Error("SL updates apply only to pending/active Premium trades.");
 const next=Number(value);
 if(!Number.isFinite(next)||next<=0)throw Error("Modified SL invalid.");
 if(trade.status==="WAITING"&&next>=trade.entryMin)throw Error("Pending Premium SL must stay below entry.");
 if(trade.sl!=null&&next<Number(trade.sl))throw Error("Premium SL can only move upward.");
 trade.sl=next;trade.exitEvents.push({label:"SL MODIFIED",price:next,at:new Date(at||Date.now()).toISOString()});return trade;
}
function recordExit(t,label,price,qty,now){
 const n=Math.min(t.remainingQty,qty);if(n<=0)return;
 t.realizedPnL+=(price-t.entryPrice)*n;t.remainingQty-=n;
 t.exitEvents.push({label,price,quantity:n,at:new Date(now).toISOString()});
 if(t.remainingQty===0){t.status="CLOSED";t.capitalCommitted=0;}
}
function processTick(t,tick,now){
 const time=Number.isFinite(now)?now:Date.now();
 const market=marketMinutesIST(time);
 if(!t||!["WAITING","ACTIVE"].includes(t.status)||!fresh(t,tick,time)||!market.weekday||market.minute<560||market.minute>930)return {trade:t,events:[],ignored:true};
 const ltp=Number(tick.ltp),events=[];
 if(market.minute>=915){
  if(t.status==="WAITING"){t.status="EXPIRED";t.capitalCommitted=0;events.push({label:"EXPIRED",reason:"No entry after 15:15 IST."});}
  else{const qty=t.remainingQty;recordExit(t,"TIME EXIT 15:15 IST",ltp,qty,time);events.push({label:"TIME EXIT 15:15 IST",price:ltp,quantity:qty,closed:true});}
  return {trade:t,events,ignored:false};
 }
 if(t.status==="WAITING"){
  if(t.mode==="RANGE"&&ltp>t.entryMax){t.status="MISSED";t.capitalCommitted=0;events.push({label:"MISSED",reason:"Price crossed above range before an in-range tick.",ltp});return {trade:t,events,ignored:false};}
  if(ltp<t.entryMin)return {trade:t,events,ignored:false};
  t.status="ACTIVE";t.entryPrice=ltp;t.entryAt=new Date(time).toISOString();t.highestLtp=ltp;
  if(t.profile==="NON_PREMIUM")t.sl=ltp-20;
  events.push({label:"PAPER BUY",price:ltp,quantity:t.totalQty});
 }
 if(t.status!=="ACTIVE")return {trade:t,events,ignored:false};
 if(t.profile==="NON_PREMIUM"){
  t.highestLtp=Math.max(Number(t.highestLtp||ltp),ltp);
  if(t.highestLtp>=t.entryPrice+t.trailingStartPoints){t.trailingActive=true;t.sl=Math.max(Number(t.sl),t.highestLtp-t.trailingGapPoints);}
  if(ltp<=t.sl){recordExit(t,"TRAILING/INITIAL SL",ltp,t.remainingQty,time);events.push({label:"CLOSED",reason:"Non-Premium stop hit.",price:ltp});}
  return {trade:t,events,ignored:false};
 }
 if(ltp<=t.sl){recordExit(t,"STOP LOSS",ltp,t.remainingQty,time);events.push({label:"CLOSED",reason:"Premium SL hit.",price:ltp});return {trade:t,events,ignored:false};}
 if(!t.t1Done&&ltp>=t.targets[0]){recordExit(t,"T1",ltp,t.t1Qty,time);t.t1Done=true;t.sl=Math.max(Number(t.sl),Number(t.entryPrice));events.push({label:"T1",price:ltp,booked:t.t1Qty,newSL:t.sl});}
 if(t.status==="ACTIVE"&&t.t1Done&&!t.t2Done&&ltp>=t.targets[1]){recordExit(t,"T2",ltp,t.t2Qty,time);t.t2Done=true;t.sl=Math.max(Number(t.sl),Number(t.targets[0]));events.push({label:"T2",price:ltp,booked:t.t2Qty,newSL:t.sl});}
 if(t.status==="ACTIVE"&&t.t2Done&&!t.t3Done&&ltp>=t.targets[2]){const q=t.remainingQty;recordExit(t,"T3",ltp,q,time);t.t3Done=true;events.push({label:"T3",price:ltp,booked:q,closed:true});}
 return {trade:t,events,ignored:false};
}
function processTickForTrades(list,tick,now){
 const results=[],updated=(Array.isArray(list)?list:[]).map(t=>{
  if(!t||String(t.securityId)!==String(tick&&tick.securityId)||t.segment!==(tick&&tick.segment))return t;
  const r=processTick(t,tick,now);if(!r.ignored)results.push({tradeId:t.id,events:r.events});return r.trade;
 });
 return {trades:updated,results};
}
function cancelPending(t){if(!t||t.status!=="WAITING")throw Error("Only an unfilled WAITING trade can be cancelled.");t.status="CANCELLED";t.capitalCommitted=0;t.exitEvents.push({label:"CANCELLED",at:new Date().toISOString()});return t;}
function replaceTrade(list,t){return (Array.isArray(list)?list:[]).map(x=>x.id===t.id?t:x);}
root.DhanMultiTradeEngine=Object.freeze({contractKey:key,marketOpenIST,isFreshTick:fresh,createTrade,addTrade,applyStopUpdate,cancelPending,processTick,processTickForTrades,replaceTrade});
})(typeof window!=="undefined"?window:globalThis);
