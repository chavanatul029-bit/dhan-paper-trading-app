const test=require("node:test");
const assert=require("node:assert/strict");
require("../multi_trade_engine.preview.js");
require("../multi_trade_feed.preview.js");
const Engine=globalThis.DhanMultiTradeEngine;
const BASE_NOW=Date.UTC(2026,11,10,4,0,0); // 09:30 IST
class FakeWebSocket{
  static instances=[];
  constructor(url){this.url=url;this.readyState=0;FakeWebSocket.instances.push(this);}
  close(){this.readyState=3;if(this.onclose)this.onclose();}
  sendMessage(data){if(this.onmessage)this.onmessage({data:JSON.stringify(data)});}
}
function makeTrade(strike,securityId){
  return Engine.createTrade({
    contract:{index:"NIFTY",expiry:"2026-12-10",option:"CE",strike,securityId,segment:"NSE_FNO",lotSize:65},
    profile:"NON_PREMIUM",mode:"RANGE",entryMin:100,entryMax:105,lots:4,createdAt:new Date(BASE_NOW).toISOString()
  });
}
test("opens one independent WebSocket per waiting/active contract",async()=>{
  FakeWebSocket.instances=[];
  const manager=globalThis.DhanMultiTradeFeedPreview.createFeedManager({Engine,WebSocketImpl:FakeWebSocket,nowFn:()=>BASE_NOW,fetchImpl:async()=>({ok:true,json:async()=>({ok:true})})});
  const count=await manager.start([makeTrade(26000,"111"),makeTrade(26100,"222")],"https://preview-worker.workers.dev");
  assert.equal(count,2);
  assert.equal(manager.connectionCount,2);
  assert.match(FakeWebSocket.instances[0].url,/securityId=111/);
  assert.match(FakeWebSocket.instances[1].url,/securityId=222/);
  manager.stop();
  assert.equal(manager.connectionCount,0);
});
test("a contract tick updates only the matching trade",async()=>{
  FakeWebSocket.instances=[];
  let latest=[],events=[];
  const manager=globalThis.DhanMultiTradeFeedPreview.createFeedManager({
    Engine,WebSocketImpl:FakeWebSocket,nowFn:()=>BASE_NOW,fetchImpl:async()=>({ok:true,json:async()=>({ok:true})}),onUpdate:(trades,result)=>{latest=trades;events=result;}
  });
  const first=makeTrade(26000,"111"),second=makeTrade(26100,"222");
  await manager.start([first,second],"https://preview-worker.workers.dev");
  const now=Date.now();
  FakeWebSocket.instances[0].sendMessage({lastTick:{
    securityId:"111",segment:"NSE_FNO",ltp:103,
    receivedAt:new Date(BASE_NOW).toISOString(),tradeTime:Math.floor(BASE_NOW/1000)
  }});
  assert.equal(latest[0].status,"ACTIVE");
  assert.equal(latest[1].status,"WAITING");
  assert.equal(events.length,1);
  manager.stop();
});
test("refuses production or non-HTTPS feed URLs",async()=>{
  const manager=globalThis.DhanMultiTradeFeedPreview.createFeedManager({Engine,WebSocketImpl:FakeWebSocket,fetchImpl:async()=>({ok:true,json:async()=>({ok:true})})});
  await assert.rejects(()=>manager.start([makeTrade(26000,"111")],"https://dhan-paper-backend-2026.chavanatul029.workers.dev"),/candidate Worker URL/);
  await assert.rejects(()=>manager.start([makeTrade(26000,"111")],"http://preview-worker.workers.dev"),/candidate Worker URL/);
});

test("starts Dhan /live subscription before opening tagged browser stream",async()=>{
  FakeWebSocket.instances=[];
  const requested=[];
  const manager=globalThis.DhanMultiTradeFeedPreview.createFeedManager({
    Engine,WebSocketImpl:FakeWebSocket,
    fetchImpl:async(url,options)=>{requested.push({url,options});return {ok:true,json:async()=>({ok:true})};}
  });
  const count=await manager.start([makeTrade(26000,"111")],"https://preview-worker.workers.dev");
  assert.equal(count,1);
  assert.equal(requested.length,1);
  assert.match(requested[0].url,/\/live\?/);
  assert.equal(requested[0].options.method,"GET");
  assert.match(FakeWebSocket.instances[0].url,/\/stream\?/);
  manager.stop();
});


test("reconnects a closed contract feed while its trade remains WAITING",async()=>{
  FakeWebSocket.instances=[];
  let requests=0;
  const manager=globalThis.DhanMultiTradeFeedPreview.createFeedManager({
    Engine,WebSocketImpl:FakeWebSocket,reconnectDelaysMs:[0],
    fetchImpl:async()=>{requests++;return {ok:true,json:async()=>({ok:true})};}
  });
  const trade=makeTrade(26000,"333");
  await manager.start([trade],"https://preview-worker.workers.dev");
  assert.equal(FakeWebSocket.instances.length,1);
  FakeWebSocket.instances[0].close();
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(requests,2);
  assert.equal(FakeWebSocket.instances.length,2);
  assert.equal(manager.connectionCount,1);
  manager.stop();
});

test("STOP cancels a pending feed reconnect",async()=>{
  FakeWebSocket.instances=[];
  let requests=0;
  const manager=globalThis.DhanMultiTradeFeedPreview.createFeedManager({
    Engine,WebSocketImpl:FakeWebSocket,reconnectDelaysMs:[20],
    fetchImpl:async()=>{requests++;return {ok:true,json:async()=>({ok:true})};}
  });
  await manager.start([makeTrade(26000,"444")],"https://preview-worker.workers.dev");
  FakeWebSocket.instances[0].close();
  manager.stop();
  await new Promise(resolve=>setTimeout(resolve,35));
  assert.equal(requests,1);
  assert.equal(FakeWebSocket.instances.length,1);
  assert.equal(manager.connectionCount,0);
});


test("adds a newly queued contract and closes feeds for trades that are no longer live",async()=>{
  FakeWebSocket.instances=[];
  const requested=[];
  const manager=globalThis.DhanMultiTradeFeedPreview.createFeedManager({
    Engine,WebSocketImpl:FakeWebSocket,nowFn:()=>BASE_NOW,
    fetchImpl:async url=>{requested.push(url);return {ok:true,json:async()=>({ok:true})};}
  });
  const first=makeTrade(26000,"551");
  await manager.start([first],"https://preview-worker.workers.dev");
  assert.equal(manager.connectionCount,1);
  const second=makeTrade(26100,"552");
  await manager.updateTrades([first,second]);
  assert.equal(manager.connectionCount,2);
  assert.equal(requested.length,2);
  first.status="CLOSED";first.remainingQty=0;
  await manager.updateTrades([first,second]);
  assert.equal(manager.connectionCount,1);
  assert.equal(FakeWebSocket.instances[0].readyState,3);
  assert.equal(FakeWebSocket.instances[1].readyState,0);
  manager.stop();
});


test("feed coordinator marks an open trade time-exit-pending at 15:15 IST",async()=>{
  FakeWebSocket.instances=[];
  let now=BASE_NOW,updates=[];
  const trade=makeTrade(26000,"771");
  Engine.processTick(trade,{securityId:"771",segment:"NSE_FNO",ltp:103,receivedAt:new Date(BASE_NOW).toISOString(),tradeTime:Math.floor(BASE_NOW/1000)},BASE_NOW);
  const manager=globalThis.DhanMultiTradeFeedPreview.createFeedManager({
    Engine,WebSocketImpl:FakeWebSocket,nowFn:()=>now,
    fetchImpl:async()=>({ok:true,json:async()=>({ok:true})}),
    onUpdate:(trades,events)=>{updates.push(events);}
  });
  await manager.start([trade],"https://preview-worker.workers.dev");
  now=Date.UTC(2026,11,10,9,45,0);
  await new Promise(resolve=>setTimeout(resolve,1100));
  assert.equal(manager.snapshot()[0].status,"ACTIVE");
  assert.equal(manager.snapshot()[0].timeExitPending,true);
  assert.equal(updates.flat().some(item=>item.events.some(event=>event.label==="TIME EXIT PENDING")),true);
  manager.stop();
});

test("periodically rechecks /live so a restarted Durable Object can restore upstream subscriptions",async()=>{
  FakeWebSocket.instances=[];
  let requests=0;
  const manager=globalThis.DhanMultiTradeFeedPreview.createFeedManager({
    Engine,WebSocketImpl:FakeWebSocket,healthCheckIntervalMs:10,
    fetchImpl:async()=>{requests++;return {ok:true,json:async()=>({ok:true})};}
  });
  await manager.start([makeTrade(26000,"881")],"https://preview-worker.workers.dev");
  await new Promise(resolve=>setTimeout(resolve,35));
  assert.ok(requests>=2,"/live should be checked again after the initial subscription");
  assert.equal(manager.connectionCount,1);
  manager.stop();
});

test("a failed periodic /live health check closes the browser stream and reconnects",async()=>{
  FakeWebSocket.instances=[];
  let requests=0;
  const manager=globalThis.DhanMultiTradeFeedPreview.createFeedManager({
    Engine,WebSocketImpl:FakeWebSocket,healthCheckIntervalMs:10,reconnectDelaysMs:[0],
    fetchImpl:async()=>{requests++;return {ok:true,json:async()=>({ok:requests!==2})};}
  });
  await manager.start([makeTrade(26000,"882")],"https://preview-worker.workers.dev");
  await new Promise(resolve=>setTimeout(resolve,50));
  assert.ok(requests>=3);
  assert.ok(FakeWebSocket.instances.length>=2);
  assert.equal(manager.connectionCount,1);
  manager.stop();
});
