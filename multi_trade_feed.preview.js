/* Browser-side multi-contract feed coordinator for the isolated Preview engine.
 * Starts each Dhan subscription via GET /live, then opens its tagged /stream socket.
 * Reconnects closed feeds with bounded backoff while the linked trade remains live.
 * Requires a separately deployed candidate Worker URL; never defaults to Production.
 */
(function(root){
  "use strict";
  function createFeedManager(options){
    const Engine=options&&options.Engine;
    const WebSocketImpl=options&&options.WebSocketImpl;
    const fetchImpl=options&&options.fetchImpl;
    const onUpdate=options&&options.onUpdate||function(){};
    const onStatus=options&&options.onStatus||function(){};
    const nowFn=options&&typeof options.nowFn==="function"?options.nowFn:()=>Date.now();
    const retryDelays=Array.isArray(options&&options.reconnectDelaysMs)?options.reconnectDelaysMs:[1000,2000,5000,10000,15000];
    if(!Engine||typeof Engine.processTickForTrades!=="function") throw new Error("Multi-trade engine is required.");
    if(typeof WebSocketImpl!=="function"||typeof fetchImpl!=="function") throw new Error("WebSocket and fetch implementations are required.");
    let sockets=new Map(),trades=[],stopped=true,latestTicks=new Map(),retryTimers=new Map(),retryCounts=new Map(),baseUrl=null,sessionTimer=null;
    function startSessionTimer(){
      if(sessionTimer!==null||typeof Engine.markSessionExitPending!=="function")return;
      const checkSessionExit=()=>{
        const result=Engine.markSessionExitPending(trades,nowFn());
        if(result.results.length){trades=result.trades;onUpdate(trades,result.results);}
      };
      checkSessionExit();
      sessionTimer=setInterval(checkSessionExit,1000);
    }
    function stopSessionTimer(){if(sessionTimer!==null){clearInterval(sessionTimer);sessionTimer=null;}}
    function key(t){return String(t.segment)+"|"+String(t.securityId);}
    function hasLiveTrade(k){return trades.some(t=>t&&key(t)===k&&["WAITING","ACTIVE"].includes(t.status));}
    function stopOne(k){
      const timer=retryTimers.get(k);if(timer!==undefined){clearTimeout(timer);retryTimers.delete(k);}
      retryCounts.delete(k);
      const ws=sockets.get(k);if(ws){sockets.delete(k);try{ws.close();}catch(_){}}
    }
    function stop(){stopped=true;stopSessionTimer();for(const k of new Set([...sockets.keys(),...retryTimers.keys()]))stopOne(k);onStatus("STOPPED");}
    function scheduleReconnect(k,t){
      if(stopped||!hasLiveTrade(k)||retryTimers.has(k))return;
      const attempt=retryCounts.get(k)||0;
      const delay=Number(retryDelays[Math.min(attempt,Math.max(0,retryDelays.length-1))]??15000);
      retryCounts.set(k,attempt+1);
      onStatus("FEED CLOSED "+k+" – RECONNECTING IN "+Math.max(0,delay)+" MS");
      const timer=setTimeout(()=>{
        retryTimers.delete(k);
        if(!stopped&&hasLiveTrade(k))subscribeOne(k,t).catch(()=>scheduleReconnect(k,t));
      },Math.max(0,delay));
      retryTimers.set(k,timer);
    }
    async function subscribeOne(k,t){
      if(stopped||!hasLiveTrade(k)||sockets.has(k))return false;
      const liveUrl=new URL("/live",baseUrl);
      liveUrl.searchParams.set("segment",t.segment);
      liveUrl.searchParams.set("securityId",t.securityId);
      let response,payload;
      try{
        response=await fetchImpl(liveUrl.toString(),{method:"GET",cache:"no-store"});
        payload=await response.json();
      }catch(error){onStatus("LIVE SUBSCRIPTION FAILED "+k);scheduleReconnect(k,t);return false;}
      if(stopped||!hasLiveTrade(k))return false;
      if(!response.ok||!payload||!payload.ok){onStatus("LIVE SUBSCRIPTION FAILED "+k+" – "+String(payload?.status||response.status));scheduleReconnect(k,t);return false;}
      const streamUrl=new URL("/stream",baseUrl);streamUrl.protocol="wss:";
      streamUrl.searchParams.set("segment",t.segment);streamUrl.searchParams.set("securityId",t.securityId);
      let ws;try{ws=new WebSocketImpl(streamUrl.toString());}catch(_){onStatus("STREAM OPEN FAILED "+k);scheduleReconnect(k,t);return false;}
      sockets.set(k,ws);
      ws.onopen=()=>{if(sockets.get(k)===ws){retryCounts.delete(k);onStatus("CONNECTED "+k);}};
      ws.onmessage=event=>{
        if(sockets.get(k)!==ws||stopped)return;
        let message;try{message=JSON.parse(event.data);}catch(_){onStatus("IGNORED INVALID JSON "+k);return;}
        const tick=message&&(message.lastTick||message.tick||message);
        if(tick&&tick.securityId!=null&&tick.segment)latestTicks.set(String(tick.segment)+"|"+String(tick.securityId),tick);
        const result=Engine.processTickForTrades(trades,tick,nowFn(),latestTicks);
        if(result.results.length){
          trades=result.trades;onUpdate(trades,result.results);
          if(!hasLiveTrade(k))stopOne(k);
        }
      };
      ws.onerror=()=>{if(sockets.get(k)===ws)onStatus("FEED ERROR "+k+" – WAITING FOR CLOSE/RECONNECT");};
      ws.onclose=()=>{
        if(sockets.get(k)===ws){sockets.delete(k);scheduleReconnect(k,t);}
      };
      return true;
    }
    async function updateTrades(nextTrades){
      if(!Array.isArray(nextTrades))throw new Error("Trade list is invalid.");
      trades=nextTrades.slice();
      const wanted=new Map();
      trades.filter(t=>t&&["WAITING","ACTIVE"].includes(t.status)).forEach(t=>wanted.set(key(t),t));
      for(const k of new Set([...sockets.keys(),...retryTimers.keys()])) if(!wanted.has(k)) stopOne(k);
      if(stopped)return 0;
      if(wanted.size)startSessionTimer();else stopSessionTimer();
      await Promise.all([...wanted.entries()].map(([k,t])=>subscribeOne(k,t)));
      return sockets.size;
    }
    async function start(nextTrades,workerBaseUrl){
      stop();
      if(!Array.isArray(nextTrades))throw new Error("Trade list is invalid.");
      let base;try{base=new URL(workerBaseUrl);}catch(_){throw new Error("Enter a valid candidate Worker URL.");}
      if(base.protocol!=="https:"||!base.hostname.endsWith(".workers.dev")||base.hostname==="dhan-paper-backend-2026.chavanatul029.workers.dev")throw new Error("Preview feed requires an HTTPS candidate Worker URL, never Production.");
      baseUrl=base;trades=nextTrades.slice();stopped=false;
      const wanted=new Map();trades.filter(t=>t&&["WAITING","ACTIVE"].includes(t.status)).forEach(t=>wanted.set(key(t),t));
      if(!wanted.size){onStatus("NO WAITING OR ACTIVE TRADES");return 0;}
      onStatus("STARTING "+wanted.size+" CONTRACT FEED(S)");
      startSessionTimer();
      await Promise.all([...wanted.entries()].map(([k,t])=>subscribeOne(k,t)));
      return sockets.size;
    }
    return Object.freeze({start,updateTrades,stop,snapshot:()=>trades.slice(),latestTick:(securityId,segment)=>latestTicks.get(String(segment)+"|"+String(securityId))||null,get connectionCount(){return sockets.size;}});
  }
  root.DhanMultiTradeFeedPreview=Object.freeze({createFeedManager});
})(typeof window!=="undefined"?window:globalThis);
