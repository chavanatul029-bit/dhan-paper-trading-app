/* Multi-trade paper engine foundation.
 * Pure state transitions only: no network, no broker orders, no DOM.
 * Integration remains disabled until the app and multi-instrument Worker are tested together.
 */
(function (root) {
  "use strict";

  const MAX_RECEIVE_AGE_MS = 1000;
  const MAX_DHAN_TRADE_AGE_MS = 15000;
  const FUTURE_TOLERANCE_MS = 2000;
  const PAPER_CAPITAL_LIMIT = 100000;
  const DAILY_LOSS_LIMIT = 10000;
  const IST_OFFSET_MS = 330 * 60 * 1000;
  const SESSION_START_MINUTE = 560;
  const SESSION_END_MINUTE = 915;
  function istClockKey(ms) { const d = new Date(Number(ms) + IST_OFFSET_MS); return [d.getUTCFullYear(), String(d.getUTCMonth()+1).padStart(2,"0"), String(d.getUTCDate()).padStart(2,"0")].join("-"); }
  function istSessionMinute(ms) { const d = new Date(Number(ms) + IST_OFFSET_MS); return {day:d.getUTCDay(), minute:d.getUTCHours()*60+d.getUTCMinutes(), key:istClockKey(ms)}; }
  function isEntrySessionOpen(ms) { const c=istSessionMinute(ms); return c.day>=1 && c.day<=5 && c.minute>=SESSION_START_MINUTE && c.minute<SESSION_END_MINUTE; }

  function contractKey(contract) {
    if (!contract || !contract.securityId || !contract.expiry || !contract.option || !contract.strike || !contract.index) {
      throw new Error("Verified contract is incomplete.");
    }
    return [
      String(contract.index).trim().toUpperCase().replace(/\s+/g, " "),
      String(contract.expiry),
      String(contract.option).trim().toUpperCase(),
      String(contract.strike)
    ].join("|");
  }

  // Resolve Telegram instrument fields against the official Dhan CSV only.
  // Never guess security IDs, lot sizes, or expiries from the signal text.
  function parseCsvExpiry(value) {
    const s = String(value || "").trim();
    let m = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})/);
    if (m) return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
    m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return null;
  }

  // Convert the reader's documented payload into engine entry fields without guessing.
  function normalizeTelegramSignal(signal) {
    if (!signal || typeof signal !== "object") throw new Error("Telegram signal is missing.");
    const entry = signal.entry || {};
    const type = String(entry.type || "").toUpperCase();
    let mode, entryMin, entryMax = null;
    if (type === "BUYING RANGE") {
      mode = "RANGE"; entryMin = Number(entry.low); entryMax = Number(entry.high);
    } else if (type === "BUY ABOVE") {
      mode = "ABOVE"; entryMin = Number(entry.price);
    } else {
      throw new Error("Telegram entry must be BUYING RANGE or BUY ABOVE.");
    }
    if (!Number.isFinite(entryMin) || entryMin <= 0 ||
        (mode === "RANGE" && (!Number.isFinite(entryMax) || entryMax < entryMin))) {
      throw new Error("Telegram entry range/trigger is invalid.");
    }
    const targets = Array.isArray(signal.targets) ? signal.targets.map(Number) : [];
    const stopLoss = signal.stop_loss == null ? null : Number(signal.stop_loss);
    return {
      symbol: String(signal.symbol || "").toUpperCase().replace(/\s+/g, " ").trim(),
      strike: Number(signal.strike),
      option: String(signal.option || "").toUpperCase().trim(),
      mode, entryMin, entryMax, targets, stopLoss,
      profile: signal.targets && signal.stop_loss != null ? "PREMIUM" : "NON_PREMIUM",
      reEntry: Boolean(signal.re_entry)
    };
  }

  function resolveContractFromCsv(rows, signal, now) {
    if (!Array.isArray(rows) || !rows.length) throw new Error("Official Dhan CSV is not loaded.");
    if (!signal || !["NIFTY", "BANK NIFTY", "SENSEX"].includes(String(signal.symbol || "").toUpperCase()) ||
        !Number.isFinite(Number(signal.strike)) || !["CE", "PE"].includes(String(signal.option || "").toUpperCase())) {
      throw new Error("Telegram instrument fields are incomplete or invalid.");
    }
    const index = String(signal.symbol).toUpperCase();
    const option = String(signal.option).toUpperCase();
    const strike = Number(signal.strike);
    const expectedFlag = index === "BANK NIFTY" ? "M" : "W";
    const today = new Date(Number.isFinite(now) ? now : Date.now());
    today.setHours(0, 0, 0, 0);
    const matches = rows.map(row => {
      const trading = String(row.SEM_TRADING_SYMBOL || "").toUpperCase().trim();
      const rowIndex = /^BANKNIFTY(?:-|$)/.test(trading) ? "BANK NIFTY" :
        /^NIFTY(?:-|$)/.test(trading) ? "NIFTY" :
        /^SENSEX(?:-|$)/.test(trading) ? "SENSEX" : "";
      const expiry = parseCsvExpiry(row.SEM_EXPIRY_DATE);
      const securityId = String(row.SEM_SMST_SECURITY_ID || "").trim();
      const lotSize = Number(row.SEM_LOT_UNITS);
      if (rowIndex !== index || String(row.SEM_OPTION_TYPE || "").toUpperCase().trim() !== option ||
          Math.abs(Number(row.SEM_STRIKE_PRICE) - strike) >= 0.001 ||
          String(row.SEM_EXPIRY_FLAG || "").toUpperCase().trim() !== expectedFlag ||
          !/^\d+$/.test(securityId) || !Number.isInteger(lotSize) || lotSize <= 0 ||
          !expiry || expiry < today) return null;
      return { row, expiry, securityId, lotSize };
    }).filter(Boolean).sort((a, b) => a.expiry - b.expiry);
    if (!matches.length) throw new Error("No future CSV-verified contract matches this Telegram instrument.");
    const chosen = matches[0];
    const expiry = chosen.expiry;
    const date = [expiry.getFullYear(), String(expiry.getMonth()+1).padStart(2,"0"), String(expiry.getDate()).padStart(2,"0")].join("-");
    return {
      index, option, strike, expiry: date, securityId: chosen.securityId,
      lotSize: chosen.lotSize,
      tradingSymbol: String(chosen.row.SEM_TRADING_SYMBOL || ""),
      exchange: String(chosen.row.SEM_EXM_EXCH_ID || ""),
      segment: String(chosen.row.SEM_SEGMENT || (index === "SENSEX" ? "BSE_FNO" : "NSE_FNO")),
      expiryFlag: expectedFlag
    };
  }

  function isFreshTick(trade, tick, now) {
    if (!trade || !tick || !Number.isFinite(Number(tick.ltp)) || Number(tick.ltp) <= 0) return false;
    if (String(tick.securityId) !== String(trade.securityId) || tick.segment !== trade.segment) return false;
    const received = new Date(tick.receivedAt).getTime();
    const tradeTime = Number(tick.tradeTime) * 1000;
    const receiveAge = now - received;
    const tradeAge = now - tradeTime;
    return Number.isFinite(received) && Number.isFinite(tradeTime) &&
      receiveAge >= -FUTURE_TOLERANCE_MS && receiveAge <= MAX_RECEIVE_AGE_MS &&
      tradeAge >= -5000 && tradeAge <= MAX_DHAN_TRADE_AGE_MS;
  }

  function createTrade(input) {
    if (!input || !input.contract) throw new Error("A CSV-verified contract is required.");
    const key = contractKey(input.contract);
    const profile = input.profile === "PREMIUM" ? "PREMIUM" : "NON_PREMIUM";
    const lots = Number(input.lots);
    const lotSize = Number(input.contract.lotSize);
    if (!Number.isInteger(lots) || lots < 1 || !Number.isInteger(lotSize) || lotSize < 1) {
      throw new Error("Valid lots and official CSV lot size are required.");
    }
    if (lots !== 4) {
      throw new Error(profile === "PREMIUM"
        ? "Premium 50/25/25 exits require exactly 4 lots."
        : "Non-Premium paper trades require exactly 4 lots.");
    }
    const mode = input.mode === "ABOVE" ? "ABOVE" : "RANGE";
    const entryMin = Number(input.entryMin);
    const entryMax = mode === "RANGE" ? Number(input.entryMax) : null;
    if (!Number.isFinite(entryMin) || entryMin <= 0 ||
        (mode === "RANGE" && (!Number.isFinite(entryMax) || entryMax < entryMin))) {
      throw new Error("Entry trigger/range is invalid.");
    }
    const initialSL = profile === "PREMIUM" ? Number(input.stopLoss) : null;
    const targets = profile === "PREMIUM" ? (input.targets || []).map(Number) : [];
    if (profile === "PREMIUM" &&
        (!Number.isFinite(initialSL) || initialSL <= 0 || initialSL >= entryMin || targets.length !== 3 ||
         targets.some((v, i) => !Number.isFinite(v) || v <= (i ? targets[i - 1] : entryMin)))) {
      throw new Error("Premium needs an SL below the entry and three increasing targets.");
    }
    const totalQty = lots * lotSize;
    return {
      id: String(input.id || (Date.now().toString(36) + Math.random().toString(36).slice(2))),
      contractKey: key, index: input.contract.index, expiry: input.contract.expiry,
      option: input.contract.option, strike: input.contract.strike,
      securityId: String(input.contract.securityId), lotSize,
      segment: input.contract.segment || (String(input.contract.index).toUpperCase() === "SENSEX" ? "BSE_FNO" : "NSE_FNO"),
      profile, sourceChannelId: input.sourceChannelId || null, sourceSignalId: input.sourceSignalId || null,
      mode, entryMin, entryMax, status: "WAITING",
      initialStopLoss: initialSL,
      sl: initialSL,
      targets,
      trailingEnabled: profile === "NON_PREMIUM",
      trailingStartPoints: 10, trailingGapPoints: 10,
      highestLtp: null, trailingActive: false,
      totalQty, remainingQty: totalQty,
      t1Qty: profile === "PREMIUM" ? totalQty * 0.5 : 0,
      t2Qty: profile === "PREMIUM" ? totalQty * 0.25 : 0,
      entryPrice: null, entryAt: null, realizedPnL: 0, timeExitPending: false,
      t1Done: false, t2Done: false, t3Done: false,
      exitEvents: [], createdAt: input.createdAt || new Date().toISOString()
    };
  }

  function applyStopUpdate(trade, stopLoss) {
    if (!trade || trade.profile !== "PREMIUM" || !["WAITING", "ACTIVE"].includes(trade.status)) {
      throw new Error("SL updates apply only to pending/active Premium trades.");
    }
    const next = Number(stopLoss);
    if (!Number.isFinite(next) || next <= 0) throw new Error("Modified SL is invalid.");
    if (trade.status === "WAITING" && next >= trade.entryMin) {
      throw new Error("A pending Premium SL must remain below the entry trigger.");
    }
    if (trade.status === "ACTIVE" && next >= trade.entryPrice) {
      // Breakeven or higher is permitted after entry, but never silently lower the stop.
      if (next < trade.sl) throw new Error("Premium SL can only be raised, not lowered.");
    }
    if (trade.sl !== null && trade.sl !== undefined && next < trade.sl) {
      throw new Error("Premium SL can only move upward.");
    }
    trade.sl = next;
    trade.exitEvents.push({ label: "SL MODIFIED", price: next, at: new Date().toISOString() });
    return trade;
  }

  function applyTargetUpdate(trade, targets) {
    if (!trade || trade.profile !== "PREMIUM" || !["WAITING", "ACTIVE"].includes(trade.status)) {
      throw new Error("Target updates apply only to pending/active Premium trades.");
    }
    const values = Array.isArray(targets) ? targets.map(Number) : [];
    const floor = trade.status === "ACTIVE" ? Number(trade.entryPrice) : Number(trade.entryMin);
    if (values.length !== 3 || values.some((v, i) => !Number.isFinite(v) || v <= (i ? values[i - 1] : floor))) {
      throw new Error("Premium target update must contain three increasing values above entry.");
    }
    trade.targets = values;
    trade.exitEvents.push({ label: "TARGETS MODIFIED", targets: values.slice(), at: new Date().toISOString() });
    return trade;
  }

  function recordExit(trade, label, price, quantity, at) {
    const qty = Math.min(trade.remainingQty, quantity);
    if (qty <= 0) return;
    trade.realizedPnL += (price - trade.entryPrice) * qty;
    trade.remainingQty -= qty;
    trade.exitEvents.push({ label, price, quantity: qty, at: new Date(at).toISOString() });
    if (trade.remainingQty === 0) { trade.status = "CLOSED"; trade.timeExitPending = false; }
  }

  function processTick(trade, tick, now) {
    const currentTime = Number.isFinite(now) ? now : Date.now();
    if (!trade || !["WAITING", "ACTIVE"].includes(trade.status) || !isFreshTick(trade, tick, currentTime)) {
      return { trade, events: [], ignored: true };
    }
    const ltp = Number(tick.ltp);
    const events = [];
    if (trade.status === "WAITING") {
      const marketClock = istSessionMinute(Number(tick.tradeTime) * 1000);
      const createdTime = Date.parse(trade.createdAt || "");
      if (!Number.isFinite(createdTime) || istClockKey(createdTime) !== marketClock.key) { trade.status="EXPIRED"; events.push({label:"EXPIRED",reason:"Intraday signal is not valid beyond its IST calendar day."}); return {trade,events,ignored:false}; }
      if (marketClock.day===0 || marketClock.day===6 || marketClock.minute<SESSION_START_MINUTE) return {trade,events:[],ignored:true};
      if (marketClock.minute>=SESSION_END_MINUTE) { trade.status="EXPIRED"; events.push({label:"EXPIRED",reason:"Entry window closed at 15:15 IST."}); return {trade,events,ignored:false}; }
      if (trade.mode === "RANGE" && ltp > trade.entryMax) {
        trade.status = "MISSED";
        events.push({ label: "MISSED", reason: "Price crossed above range before an in-range entry tick.", ltp });
        return { trade, events, ignored: false };
      }
      if ((trade.mode === "RANGE" && ltp < trade.entryMin) ||
          (trade.mode === "ABOVE" && ltp < trade.entryMin)) {
        return { trade, events, ignored: false };
      }
      trade.status = "ACTIVE";
      trade.entryPrice = ltp;
      trade.entryAt = new Date(currentTime).toISOString();
      if (trade.profile === "NON_PREMIUM") trade.sl = ltp - 20;
      trade.highestLtp = ltp;
      events.push({ label: "PAPER BUY", price: ltp, quantity: trade.totalQty });
    }

    if (trade.status !== "ACTIVE") return { trade, events, ignored: false };

    const marketClock=istSessionMinute(Number(tick.tradeTime)*1000);
    const entryTime=Date.parse(trade.entryAt || "");
    const entryDayKey=Number.isFinite(entryTime)?istClockKey(entryTime):marketClock.key;
    if (marketClock.key!==entryDayKey || marketClock.minute>=SESSION_END_MINUTE) { recordExit(trade,"INTRADAY TIME EXIT",ltp,trade.remainingQty,currentTime); events.push({label:"TIME EXIT",reason:"First fresh Dhan tick at/after 15:15 IST or on a later trading day.",price:ltp}); return {trade,events,ignored:false}; }

    if (trade.profile === "NON_PREMIUM") {
      trade.highestLtp = Math.max(Number(trade.highestLtp || ltp), ltp);
      if (trade.highestLtp >= trade.entryPrice + trade.trailingStartPoints) {
        trade.trailingActive = true;
        const candidate = trade.highestLtp - trade.trailingGapPoints;
        trade.sl = Math.max(Number(trade.sl), candidate);
      }
      if (ltp <= trade.sl) {
        recordExit(trade, "TRAILING STOP LOSS", ltp, trade.remainingQty, currentTime);
        events.push({ label: "CLOSED", reason: "Non-Premium trailing/initial stop hit.", price: ltp });
      }
      return { trade, events, ignored: false };
    }

    if (ltp <= trade.sl) {
      recordExit(trade, "STOP LOSS", ltp, trade.remainingQty, currentTime);
      events.push({ label: "CLOSED", reason: "Premium stop loss hit.", price: ltp });
      return { trade, events, ignored: false };
    }
    if (!trade.t1Done && ltp >= trade.targets[0]) {
      recordExit(trade, "T1", ltp, trade.t1Qty, currentTime);
      trade.t1Done = true;
      trade.sl = Math.max(Number(trade.sl), Number(trade.entryPrice));
      events.push({ label: "T1", price: ltp, booked: trade.t1Qty, newSL: trade.sl });
    }
    if (trade.status === "ACTIVE" && trade.t1Done && !trade.t2Done && ltp >= trade.targets[1]) {
      recordExit(trade, "T2", ltp, trade.t2Qty, currentTime);
      trade.t2Done = true;
      trade.sl = Math.max(Number(trade.sl), Number(trade.targets[0]));
      events.push({ label: "T2", price: ltp, booked: trade.t2Qty, newSL: trade.sl });
    }
    if (trade.status === "ACTIVE" && trade.t2Done && !trade.t3Done && ltp >= trade.targets[2]) {
      const finalQty = trade.remainingQty;
      recordExit(trade, "T3", ltp, finalQty, currentTime);
      trade.t3Done = true;
      events.push({ label: "T3", price: ltp, booked: finalQty, closed: true });
    }
    return { trade, events, ignored: false };
  }

  // Mark an intraday exit as pending at 15:15 IST without inventing a fill price.
  // The trade remains subscribed until a fresh matching Dhan tick confirms the paper exit.
  function markSessionExitPending(activeTrades, now) {
    const currentTime = Number.isFinite(now) ? now : Date.now();
    const clock = istSessionMinute(currentTime);
    const list = Array.isArray(activeTrades) ? activeTrades : [];
    const results = [];
    const updated = list.map(trade => {
      if (!trade || trade.status !== "ACTIVE" || trade.timeExitPending) return trade;
      const entryTime = Date.parse(trade.entryAt || "");
      if (!Number.isFinite(entryTime)) return trade;
      const entryDay = istClockKey(entryTime);
      if (clock.key > entryDay || (clock.key === entryDay && clock.minute >= SESSION_END_MINUTE)) {
        trade.timeExitPending = true;
        results.push({ tradeId: trade.id, events: [{ label: "TIME EXIT PENDING", reason: "15:15 IST reached; waiting for a fresh matching Dhan tick to confirm the paper exit." }] });
      }
      return trade;
    });
    return { trades: updated, results };
  }

  // Apply one genuine feed tick only to matching trades; unrelated contracts stay untouched.
  function getRiskSnapshot(activeTrades, latestTicks, now, excludeTradeId) {
    const list = Array.isArray(activeTrades) ? activeTrades : [];
    const dayKey = istClockKey(now);
    let capitalReserved = 0, realizedToday = 0, unrealizedOpen = 0, allOpenTicksFresh = true;
    const tickFor = trade => latestTicks instanceof Map ? latestTicks.get(String(trade.segment)+"|"+String(trade.securityId)) : (latestTicks && latestTicks[String(trade.segment)+"|"+String(trade.securityId)]);
    for (const trade of list) {
      if (!trade) continue;
      for (const event of (trade.exitEvents || [])) {
        const eventTime = Date.parse(event.at || "");
        if (Number.isFinite(eventTime) && istClockKey(eventTime) === dayKey && Number.isFinite(Number(event.price)) && Number.isFinite(Number(event.quantity))) realizedToday += (Number(event.price)-Number(trade.entryPrice||0))*Number(event.quantity);
      }
      if (trade.id === excludeTradeId) continue;
      if (trade.status === "WAITING") { const reserve = trade.mode === "RANGE" ? Number(trade.entryMax) : Number(trade.entryMin); capitalReserved += Math.max(0,reserve)*Number(trade.totalQty||0); }
      else if (trade.status === "ACTIVE") {
        capitalReserved += Math.max(0,Number(trade.entryPrice||0))*Number(trade.remainingQty||0);
        const latest=tickFor(trade);
        if (!isFreshTick(trade,latest,now)) allOpenTicksFresh=false;
        else unrealizedOpen += (Number(latest.ltp)-Number(trade.entryPrice))*Number(trade.remainingQty||0);
      }
    }
    return {capitalReserved,realizedToday,unrealizedOpen,dailyPnL:realizedToday+unrealizedOpen,allOpenTicksFresh,capitalLimit:PAPER_CAPITAL_LIMIT,dailyLossLimit:DAILY_LOSS_LIMIT};
  }

  function processTickForTrades(activeTrades, tick, now, latestTicks) {
    const list=Array.isArray(activeTrades)?activeTrades:[];
    const currentTime=Number.isFinite(now)?now:Date.now();
    const tickMap=latestTicks instanceof Map?latestTicks:new Map(Object.entries(latestTicks||{}));
    if(tick&&tick.securityId!=null&&tick.segment) tickMap.set(String(tick.segment)+"|"+String(tick.securityId),tick);
    const results=[];
    const updated=list.map(trade=>{
      if(!trade||String(trade.securityId)!==String(tick?.securityId)||trade.segment!==tick?.segment) return trade;
      if(trade.status==="WAITING"&&isFreshTick(trade,tick,currentTime)){
        const ltp=Number(tick.ltp);
        const reached=trade.mode==="RANGE"?(ltp>=Number(trade.entryMin)&&ltp<=Number(trade.entryMax)):(ltp>=Number(trade.entryMin));
        if(reached){
          const risk=getRiskSnapshot(list,tickMap,currentTime,trade.id);
          if(!risk.allOpenTicksFresh){trade.riskHoldReason="WAITING_FOR_FRESH_TICKS_ON_ALL_OPEN_TRADES";return trade;}
          trade.riskHoldReason=null;
          const required=ltp*Number(trade.totalQty||0);
          if(risk.capitalReserved+required>PAPER_CAPITAL_LIMIT){trade.status="BLOCKED_CAPITAL";results.push({tradeId:trade.id,events:[{label:"ENTRY BLOCKED",reason:"Aggregate paper capital limit of INR 100000 would be exceeded.",requiredCapital:required,reservedCapital:risk.capitalReserved}]});return trade;}
          if(risk.dailyPnL<=-DAILY_LOSS_LIMIT){trade.status="BLOCKED_DAILY_LOSS";results.push({tradeId:trade.id,events:[{label:"ENTRY BLOCKED",reason:"Daily paper loss limit of INR 10000 has been reached.",dailyPnL:risk.dailyPnL}]});return trade;}
        }
      }
      const result=processTick(trade,tick,currentTime);
      if(!result.ignored) results.push({tradeId:trade.id,events:result.events});
      return result.trade;
    });
    return {trades:updated,results,risk:getRiskSnapshot(updated,tickMap,currentTime)};
  }
  function addTrade(activeTrades, trade) {
    const list = Array.isArray(activeTrades) ? activeTrades.slice() : [];
    const live = item => item && ["WAITING", "ACTIVE"].includes(item.status);
    if (list.some(item => live(item) && item.contractKey === trade.contractKey)) {
      throw new Error("This exact contract already has a pending or active trade.");
    }
    if (trade.sourceChannelId && list.some(item => live(item) &&
        String(item.sourceChannelId || "") === String(trade.sourceChannelId))) {
      throw new Error("This Telegram channel already has a pending or active trade.");
    }
    if (list.some(item => item.id === trade.id)) throw new Error("Trade ID already exists.");
    list.push(trade);
    return list;
  }

  // Apply only a linked Telegram update to its own root signal trade.
  // EXIT without an explicit price requires a matching fresh live tick; never invent a fill.
  function applyTelegramUpdate(trades, signalRecord, update, lastTick, now) {
    const list = Array.isArray(trades) ? trades.slice() : [];
    if (!signalRecord || !update || !update.updateId) throw new Error("Linked signal update is incomplete.");
    const channelId = String(signalRecord.channelId || "");
    const rootId = String(signalRecord.rootMessageId || "");
    const alreadyApplied = list.some(t => String(t?.sourceChannelId || "") === channelId &&
      String(t?.sourceSignalId || "") === rootId && Array.isArray(t.appliedUpdateIds) && t.appliedUpdateIds.includes(update.updateId));
    if (alreadyApplied) return { trades: list, status: "DUPLICATE_IGNORED" };
    const linked = list.slice().reverse().find(t => String(t.sourceChannelId || "") === channelId &&
      String(t.sourceSignalId || "") === rootId);
    if (!linked) throw new Error("No paper trade is linked to this Telegram root signal.");
    const type = String(update.type || "").toUpperCase();
    if (type === "CANCEL") {
      if (linked.status !== "WAITING") throw new Error("CANCEL applies only to a waiting paper entry.");
      linked.status = "CANCELLED";
    } else if (type === "MODIFY_SL") {
      applyStopUpdate(linked, update.value);
    } else if (type === "SET_TARGETS") {
      applyTargetUpdate(linked, update.targets || update.value);
    } else if (type === "PRICE_UPDATE") {
      if (linked.status !== "WAITING") throw new Error("Price/range updates apply only before paper entry.");
      const from = Number(update.value?.from), to = Number(update.value?.to);
      if (!Number.isFinite(from) || from <= 0 || !Number.isFinite(to) || to < from) throw new Error("Updated entry range is invalid.");
      linked.mode = "RANGE"; linked.entryMin = from; linked.entryMax = to;
      linked.exitEvents.push({ label: "ENTRY RANGE MODIFIED", from, to, at: new Date().toISOString() });
    } else if (type === "EXIT") {
      if (linked.status !== "ACTIVE") throw new Error("EXIT applies only to an active paper trade.");
      let price = Number(update.price);
      if (!Number.isFinite(price) || price <= 0) {
        const currentTime = Number.isFinite(now) ? now : Date.now();
        if (!isFreshTick(linked, lastTick, currentTime)) throw new Error("EXIT has no price and no matching fresh Dhan tick.");
        price = Number(lastTick.ltp);
      }
      recordExit(linked, "TELEGRAM EXIT", price, linked.remainingQty, Number.isFinite(now) ? now : Date.now());
    } else if (type === "RE_ENTRY") {
      if (linked.status !== "CLOSED") throw new Error("RE_ENTRY is allowed only after the previous linked trade is CLOSED.");
      const next = createTrade({
        id: String(update.updateId), contract: update.contract || {
          index: linked.index, expiry: linked.expiry, option: linked.option, strike: linked.strike,
          securityId: linked.securityId, segment: linked.segment,
          lotSize: linked.lotSize
        },
        profile: linked.profile, mode: update.mode, entryMin: update.entryMin, entryMax: update.entryMax,
        lots: update.lots || (linked.totalQty / linked.lotSize), stopLoss: linked.initialStopLoss, targets: linked.targets,
        sourceChannelId: channelId, sourceSignalId: rootId
      });
      const withReEntry = addTrade(list, next);
      linked.appliedUpdateIds = (linked.appliedUpdateIds || []).concat(String(update.updateId)).slice(-100);
      return { trades: withReEntry, status: "RE_ENTRY_QUEUED", trade: next };
    } else {
      throw new Error("Unsupported Telegram update type.");
    }
    linked.appliedUpdateIds = (linked.appliedUpdateIds || []).concat(String(update.updateId)).slice(-100);
    return { trades: list, status: type + "_APPLIED", trade: linked };
  }

  function replaceTrade(activeTrades, updatedTrade) {
    return (Array.isArray(activeTrades) ? activeTrades : []).map(item =>
      item.id === updatedTrade.id ? updatedTrade : item
    );
  }

  root.DhanMultiTradeEngine = Object.freeze({
    contractKey, parseCsvExpiry, normalizeTelegramSignal, resolveContractFromCsv, isFreshTick, createTrade, applyStopUpdate, applyTargetUpdate,
    processTick, processTickForTrades, getRiskSnapshot, markSessionExitPending, isEntrySessionOpen, addTrade, applyTelegramUpdate, replaceTrade
  });
})(typeof window !== "undefined" ? window : globalThis);
