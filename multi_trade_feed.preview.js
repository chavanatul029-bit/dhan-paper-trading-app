/* Browser-side multi-contract feed coordinator for the isolated Preview engine.
 * Opens one read-only WebSocket per distinct Dhan contract. No broker/order APIs.
 * The caller must provide the candidate Worker URL explicitly; never defaults to Production.
 */
(function(root){
  "use strict";
  function createFeedManager(options){
    const Engine=options&&options.Engine;
    const WebSocketImpl=options&&options.WebSocketImpl;
    const onUpdate=options&&options.onUpdate||function(){};
    const onStatus=options&&options.onStatus||function(){};
    if(!Engine||typeof Engine.processTickForTrades!=="function") throw new Error("Multi-trade engine is required.");
    if(typeof WebSocketImpl!=="function") throw new Error("WebSocket implementation is required.");
    let sockets=new Map(), trades=[];
    function key(t){return String(t.segment)+"|"+String(t.securityId);}
    function stopOne(k){const ws=sockets.get(k);if(ws){sockets.delete(k);try{ws.close();}catch(_){}}}
    function stop(){for(const k of Array.from(sockets.keys())) stopOne(k);onStatus("STOPPED");}
    function start(nextTrades, workerBaseUrl){
      stop();
      if(!Array.isArray(nextTrades)) throw new Error("Trade list is invalid.");
      let base;
      try{base=new URL(workerBaseUrl);}catch(_){throw new Error("Enter a valid candidate Worker URL.");}
      if(base.protocol!=="https:" || !base.hostname.endsWith(".workers.dev") || base.hostname==="dhan-paper-backend-2026.chavanatul029.workers.dev") throw new Error("Preview feed requires an HTTPS candidate Worker URL, never Production.");
      trades=nextTrades.slice();
      const wanted=new Map();
      trades.filter(t=>t&&["WAITING","ACTIVE"].includes(t.status)).forEach(t=>wanted.set(key(t),t));
      if(!wanted.size){onStatus("NO WAITING OR ACTIVE TRADES");return 0;}
      for(const [k,t] of wanted){
        const url=new URL("/stream",base);
        url.protocol="wss:";
        url.searchParams.set("segment",t.segment);
        url.searchParams.set("securityId",t.securityId);
        const ws=new WebSocketImpl(url.toString());
        sockets.set(k,ws);
        ws.onopen=()=>{if(sockets.get(k)===ws)onStatus("CONNECTED "+k);};
        ws.onmessage=event=>{
          if(sockets.get(k)!==ws)return;
          let payload;try{payload=JSON.parse(event.data);}catch(_){onStatus("IGNORED INVALID JSON "+k);return;}
          const tick=payload&& (payload.lastTick||payload.tick||payload);
          const result=Engine.processTickForTrades(trades,tick,Date.now());
          if(result.results.length){
            trades=result.trades;
            onUpdate(trades,result.results);
            const stillNeeded=trades.some(x=>key(x)===k&&["WAITING","ACTIVE"].includes(x.status));
            if(!stillNeeded)stopOne(k);
          }
        };
        ws.onerror=()=>{if(sockets.get(k)===ws)onStatus("FEED ERROR "+k+" – PROCESSING PAUSED");};
        ws.onclose=()=>{if(sockets.get(k)===ws){sockets.delete(k);onStatus("FEED CLOSED "+k+" – RECONNECT REQUIRED");}};
      }
      onStatus("OPENING "+sockets.size+" CONTRACT FEED(S)");
      return sockets.size;
    }
    function snapshot(){return trades.slice();}
    return Object.freeze({start,stop,snapshot,get connectionCount(){return sockets.size;}});
  }
  root.DhanMultiTradeFeedPreview=Object.freeze({createFeedManager});
})(typeof window!=="undefined"?window:globalThis);
