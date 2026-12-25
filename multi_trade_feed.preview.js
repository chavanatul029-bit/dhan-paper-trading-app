/* Browser-side multi-contract feed coordinator for the isolated Preview engine.
 * Starts each Dhan subscription via GET /live, then opens its tagged /stream socket.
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
    if(!Engine||typeof Engine.processTickForTrades!=="function") throw new Error("Multi-trade engine is required.");
    if(typeof WebSocketImpl!=="function"||typeof fetchImpl!=="function") throw new Error("WebSocket and fetch implementations are required.");
    let sockets=new Map(), trades=[], stopped=true, latestTicks=new Map();
    function key(t){return String(t.segment)+"|"+String(t.securityId);}
    function stopOne(k){const ws=sockets.get(k);if(ws){sockets.delete(k);try{ws.close();}catch(_){}}}
    function stop(){stopped=true;for(const k of Array.from(sockets.keys()))stopOne(k);onStatus("STOPPED");}
    async function start(nextTrades,workerBaseUrl){
      stop();
      if(!Array.isArray(nextTrades))throw new Error("Trade list is invalid.");
      let base;try{base=new URL(workerBaseUrl);}catch(_){throw new Error("Enter a valid candidate Worker URL.");}
      if(base.protocol!=="https:"||!base.hostname.endsWith(".workers.dev")||base.hostname==="dhan-paper-backend-2026.chavanatul029.workers.dev")throw new Error("Preview feed requires an HTTPS candidate Worker URL, never Production.");
      trades=nextTrades.slice();stopped=false;
      const wanted=new Map();
      trades.filter(t=>t&&["WAITING","ACTIVE"].includes(t.status)).forEach(t=>wanted.set(key(t),t));
      if(!wanted.size){onStatus("NO WAITING OR ACTIVE TRADES");return 0;}
      onStatus("STARTING "+wanted.size+" CONTRACT FEED(S)");
      const jobs=[...wanted.entries()].map(async([k,t])=>{
        const liveUrl=new URL("/live",base);
        liveUrl.searchParams.set("segment",t.segment);
        liveUrl.searchParams.set("securityId",t.securityId);
        let response,payload;
        try{
          response=await fetchImpl(liveUrl.toString(),{method:"GET",cache:"no-store"});
          payload=await response.json();
        }catch(error){onStatus("LIVE SUBSCRIPTION FAILED "+k);return;}
        if(stopped)return;
        if(!response.ok||!payload||!payload.ok){onStatus("LIVE SUBSCRIPTION FAILED "+k+" – "+String(payload?.status||response.status));return;}
        const streamUrl=new URL("/stream",base);
        streamUrl.protocol="wss:";
        streamUrl.searchParams.set("segment",t.segment);
        streamUrl.searchParams.set("securityId",t.securityId);
        let ws;
        try{ws=new WebSocketImpl(streamUrl.toString());}catch(_){onStatus("STREAM OPEN FAILED "+k);return;}
        sockets.set(k,ws);
        ws.onopen=()=>{if(sockets.get(k)===ws)onStatus("CONNECTED "+k);};
        ws.onmessage=event=>{
          if(sockets.get(k)!==ws||stopped)return;
          let message;try{message=JSON.parse(event.data);}catch(_){onStatus("IGNORED INVALID JSON "+k);return;}
          const tick=message&&(message.lastTick||message.tick||message);
          if(tick&&tick.securityId!=null&&tick.segment) latestTicks.set(String(tick.segment)+"|"+String(tick.securityId),tick);
          const result=Engine.processTickForTrades(trades,tick,Date.now());
          if(result.results.length){
            trades=result.trades;
            onUpdate(trades,result.results);
            if(!trades.some(x=>key(x)===k&&["WAITING","ACTIVE"].includes(x.status)))stopOne(k);
          }
        };
        ws.onerror=()=>{if(sockets.get(k)===ws)onStatus("FEED ERROR "+k+" – PROCESSING PAUSED");};
        ws.onclose=()=>{if(sockets.get(k)===ws){sockets.delete(k);onStatus("FEED CLOSED "+k+" – RECONNECT REQUIRED");}};
      });
      await Promise.all(jobs);
      return sockets.size;
    }
    return Object.freeze({start,stop,snapshot:()=>trades.slice(),latestTick:(securityId,segment)=>latestTicks.get(String(segment)+"|"+String(securityId))||null,get connectionCount(){return sockets.size;}});
  }
  root.DhanMultiTradeFeedPreview=Object.freeze({createFeedManager});
})(typeof window!=="undefined"?window:globalThis);
