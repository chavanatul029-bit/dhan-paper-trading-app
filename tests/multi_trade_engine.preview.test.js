const test = require("node:test");
const fs = require("node:fs");
const vm = require("node:vm");
const assert = require("node:assert/strict");
require("../multi_trade_engine.preview.js");

const engine = globalThis.DhanMultiTradeEngine;
const BASE_NOW = Date.UTC(2026, 11, 10, 4, 0, 0); // 09:30 IST on a trading day
const contract = {
  index: "NIFTY", expiry: "2026-12-10", option: "CE", strike: 26000,
  securityId: "12345", segment: "NSE_FNO", lotSize: 65
};
function tick(ltp, now, overrides = {}) {
  return {
    securityId: "12345", segment: "NSE_FNO", ltp,
    receivedAt: new Date(now).toISOString(),
    tradeTime: Math.floor(now / 1000),
    ...overrides
  };
}
function nonPremium(mode = "RANGE") {
  return engine.createTrade({
    contract, profile: "NON_PREMIUM", mode, entryMin: 100,
    entryMax: mode === "RANGE" ? 105 : null, lots: 4,
    createdAt: new Date(BASE_NOW).toISOString()
  });
}
function premium() {
  return engine.createTrade({
    contract, profile: "PREMIUM", mode: "RANGE", entryMin: 100,
    entryMax: 105, stopLoss: 90, targets: [110, 120, 130], lots: 4,
    createdAt: new Date(BASE_NOW).toISOString()
  });
}

test("normalizes whitespace in contract names for duplicate protection", () => {
  const spaced = { ...contract, index: "  NIFTY   " };
  const normalized = { ...contract, index: "NIFTY" };
  assert.equal(engine.contractKey(spaced), engine.contractKey(normalized));
});
test("blocks a duplicate pending/active contract", () => {
  const first = nonPremium();
  assert.throws(() => engine.addTrade([first], nonPremium()), /already has/);
});
test("blocks same instrument expiry option strike even if a different security ID is supplied", () => {
  const first = nonPremium();
  const alternateId = engine.createTrade({
    ...{
      contract: { ...contract, securityId: "99999" },
      profile: "NON_PREMIUM", mode: "RANGE", entryMin: 100,
      entryMax: 105, lots: 4
    }
  });
  assert.throws(() => engine.addTrade([first], alternateId), /already has/);
});
test("misses a range if price is already above it", () => {
  const trade = nonPremium();
  const result = engine.processTick(trade, tick(106, BASE_NOW), BASE_NOW);
  assert.equal(result.trade.status, "MISSED");
});
test("enters only on a fresh tick inside the range", () => {
  const trade = nonPremium();
  const result = engine.processTick(trade, tick(103, BASE_NOW), BASE_NOW);
  assert.equal(result.trade.status, "ACTIVE");
  assert.equal(result.trade.entryPrice, 103);
  assert.equal(result.trade.sl, 83);
});
test("blocks stale ticks", () => {
  const trade = nonPremium();
  const stale = tick(103, BASE_NOW, { receivedAt: new Date(97000).toISOString() });
  const result = engine.processTick(trade, stale, BASE_NOW);
  assert.equal(result.ignored, true);
  assert.equal(result.trade.status, "WAITING");
});
test("non-premium trailing stop ratchets upward and never uses a fixed target", () => {
  const trade = nonPremium();
  engine.processTick(trade, tick(100, BASE_NOW), BASE_NOW);
  engine.processTick(trade, tick(112, BASE_NOW + 1000), BASE_NOW + 1000);
  assert.equal(trade.trailingActive, true);
  assert.equal(trade.sl, 102);
  engine.processTick(trade, tick(108, BASE_NOW + 2000), BASE_NOW + 2000);
  assert.equal(trade.sl, 102);
  const closed = engine.processTick(trade, tick(102, BASE_NOW + 3000), BASE_NOW + 3000);
  assert.equal(closed.trade.status, "CLOSED");
});
test("premium books 50/25/25 and advances its stop", () => {
  const trade = premium();
  engine.processTick(trade, tick(105, BASE_NOW), BASE_NOW);
  engine.processTick(trade, tick(110, BASE_NOW + 1000), BASE_NOW + 1000);
  assert.equal(trade.remainingQty, 130);
  assert.equal(trade.sl, 105);
  engine.processTick(trade, tick(120, BASE_NOW + 2000), BASE_NOW + 2000);
  assert.equal(trade.remainingQty, 65);
  assert.equal(trade.sl, 110);
  const final = engine.processTick(trade, tick(130, BASE_NOW + 3000), BASE_NOW + 3000);
  assert.equal(trade.status, "CLOSED");
  assert.equal(trade.remainingQty, 0);
  assert.equal(final.events.find(event => event.label === "T3").booked, 65);
});
test("premium rejects an initial stop at or above the entry", () => {
  assert.throws(() => engine.createTrade({
    contract, profile: "PREMIUM", mode: "RANGE", entryMin: 100,
    entryMax: 105, stopLoss: 100, targets: [110, 120, 130], lots: 4
  }), /SL below the entry/);
});
test("premium requires lot multiples of four", () => {
  assert.throws(() => engine.createTrade({
    contract, profile: "PREMIUM", mode: "RANGE", entryMin: 100,
    entryMax: 105, stopLoss: 90, targets: [110, 120, 130], lots: 3
  }), /exactly 4 lots/);
});


test("BUY ABOVE waits below trigger and enters at or above trigger", () => {
  const trade = nonPremium("ABOVE");
  const waiting = engine.processTick(trade, tick(99, BASE_NOW), BASE_NOW);
  assert.equal(waiting.trade.status, "WAITING");
  const entered = engine.processTick(trade, tick(100, BASE_NOW + 1000), BASE_NOW + 1000);
  assert.equal(entered.trade.status, "ACTIVE");
  assert.equal(entered.trade.entryPrice, 100);
});

test("allows different contracts to remain active at the same time", () => {
  const first = nonPremium();
  const otherContract = { ...contract, strike: 26100, securityId: "67890" };
  const second = engine.createTrade({
    contract: otherContract, profile: "NON_PREMIUM", mode: "RANGE",
    entryMin: 100, entryMax: 105, lots: 4
  });
  const active = engine.addTrade([first], second);
  assert.equal(active.length, 2);
  assert.notEqual(active[0].contractKey, active[1].contractKey);
});

test("Premium SL modification remains available after T1 and cannot move downward", () => {
  const trade = premium();
  engine.processTick(trade, tick(105, BASE_NOW), BASE_NOW);
  engine.processTick(trade, tick(110, BASE_NOW + 1000), BASE_NOW + 1000);
  assert.equal(trade.t1Done, true);
  assert.equal(trade.sl, 105);
  engine.applyStopUpdate(trade, 108);
  assert.equal(trade.sl, 108);
  assert.throws(() => engine.applyStopUpdate(trade, 107), /only be raised/);
});

test("pending Premium SL update must stay below the entry trigger", () => {
  const trade = premium();
  assert.throws(() => engine.applyStopUpdate(trade, 100), /below the entry trigger/);
  assert.throws(() => engine.applyStopUpdate(trade, 105), /below the entry trigger/);
  engine.applyStopUpdate(trade, 95);
  assert.equal(trade.sl, 95);
});

test("processing one trade does not mutate a different contract trade", () => {
  const first = nonPremium();
  const otherContract = { ...contract, strike: 26200, securityId: "77777" };
  const second = engine.createTrade({
    contract: otherContract, profile: "NON_PREMIUM", mode: "RANGE",
    entryMin: 200, entryMax: 205, lots: 4
  });
  engine.processTick(first, tick(103, BASE_NOW), BASE_NOW);
  assert.equal(first.status, "ACTIVE");
  assert.equal(second.status, "WAITING");
  assert.equal(second.entryPrice, null);
});

test("routes each fresh tick only to trades with matching security ID and segment", () => {
  const first = nonPremium();
  const secondContract = { ...contract, strike: 26300, securityId: "88888" };
  const second = engine.createTrade({
    contract: secondContract, profile: "NON_PREMIUM", mode: "RANGE",
    entryMin: 200, entryMax: 205, lots: 4
  });
  const routed = engine.processTickForTrades([first, second], tick(103, BASE_NOW), BASE_NOW);
  assert.equal(routed.trades[0].status, "ACTIVE");
  assert.equal(routed.trades[1].status, "WAITING");
  assert.equal(routed.results.length, 1);
  assert.equal(routed.results[0].tradeId, first.id);
});

test("normalizes actual Telegram Reader BUYING RANGE payload", () => {
  const normalized = engine.normalizeTelegramSignal({
    symbol: "BANK NIFTY", strike: 60000, option: "PE",
    entry: { type: "BUYING RANGE", low: 210, high: 225 }
  });
  assert.equal(normalized.symbol, "BANK NIFTY");
  assert.equal(normalized.mode, "RANGE");
  assert.equal(normalized.entryMin, 210);
  assert.equal(normalized.entryMax, 225);
  assert.equal(normalized.profile, "NON_PREMIUM");
});
test("normalizes Premium BUY ABOVE payload", () => {
  const normalized = engine.normalizeTelegramSignal({
    symbol: "NIFTY", strike: 26000, option: "CE",
    entry: { type: "BUY ABOVE", price: 180 },
    stop_loss: 150, targets: [210, 230, 250]
  });
  assert.equal(normalized.mode, "ABOVE");
  assert.equal(normalized.entryMin, 180);
  assert.equal(normalized.stopLoss, 150);
  assert.deepEqual(normalized.targets, [210, 230, 250]);
  assert.equal(normalized.profile, "PREMIUM");
});
test("rejects malformed Telegram entry rather than guessing", () => {
  assert.throws(() => engine.normalizeTelegramSignal({
    symbol: "NIFTY", strike: 26000, option: "CE"
  }), /BUYING RANGE or BUY ABOVE/);
});
test("enforces one active trade per Telegram channel", () => {
  const first = engine.createTrade({
    contract, profile: "NON_PREMIUM", mode: "ABOVE", entryMin: 100,
    lots: 4, sourceChannelId: "-1001628501495", sourceSignalId: "root-a"
  });
  const different = engine.createTrade({
    contract: { ...contract, strike: 26100, securityId: "67890" },
    profile: "NON_PREMIUM", mode: "ABOVE", entryMin: 100,
    lots: 4, sourceChannelId: "-1001628501495", sourceSignalId: "root-b"
  });
  assert.throws(() => engine.addTrade([first], different), /channel already has/);
});
test("allows a new channel to trade a different contract", () => {
  const first = engine.createTrade({
    contract, profile: "NON_PREMIUM", mode: "ABOVE", entryMin: 100,
    lots: 4, sourceChannelId: "-1001628501495"
  });
  const second = engine.createTrade({
    contract: { ...contract, strike: 26100, securityId: "67890" },
    profile: "NON_PREMIUM", mode: "ABOVE", entryMin: 100,
    lots: 4, sourceChannelId: "-1004460764976"
  });
  assert.equal(engine.addTrade([first], second).length, 2);
});

test("RE_ENTRY is allowed only after close and duplicate update is idempotent", () => {
  const old = engine.createTrade({
    contract, profile: "NON_PREMIUM", mode: "ABOVE", entryMin: 100,
    lots: 4, sourceChannelId: "channel-x", sourceSignalId: "root-77"
  });
  old.status = "CLOSED";
  old.remainingQty = 0;
  const record = { channelId: "channel-x", rootMessageId: "root-77" };
  const update = { type: "RE_ENTRY", updateId: "root-77:88", mode: "RANGE", entryMin: 105, entryMax: 110 };
  const first = engine.applyTelegramUpdate([old], record, update);
  assert.equal(first.status, "RE_ENTRY_QUEUED");
  assert.equal(first.trade.status, "WAITING");
  assert.equal(first.trade.totalQty, 4 * contract.lotSize);
  const repeated = engine.applyTelegramUpdate(first.trades, record, update);
  assert.equal(repeated.status, "DUPLICATE_IGNORED");
  assert.equal(repeated.trades.length, 2);
});
test("RE_ENTRY is rejected while the previous channel trade is not closed", () => {
  const old = engine.createTrade({
    contract, profile: "NON_PREMIUM", mode: "ABOVE", entryMin: 100,
    lots: 4, sourceChannelId: "channel-y", sourceSignalId: "root-78"
  });
  const update = { type: "RE_ENTRY", updateId: "root-78:89", mode: "ABOVE", entryMin: 105, entryMax: null };
  assert.throws(() => engine.applyTelegramUpdate([old], {
    channelId: "channel-y", rootMessageId: "root-78"
  }, update), /only after the previous linked trade is CLOSED/);
});
test("EXIT without message price uses only a matching fresh Dhan tick", () => {
  const old = engine.createTrade({
    contract, profile: "NON_PREMIUM", mode: "ABOVE", entryMin: 100,
    lots: 4, sourceChannelId: "channel-z", sourceSignalId: "root-79"
  });
  old.status = "ACTIVE"; old.entryPrice = 100; old.remainingQty = old.totalQty;
  const record = { channelId: "channel-z", rootMessageId: "root-79" };
  const update = { type: "EXIT", updateId: "root-79:90" };
  const now = 200000;
  const staleTick = tick(112, now, { receivedAt: new Date(now - 5000).toISOString() });
  assert.throws(() => engine.applyTelegramUpdate([old], record, update, staleTick, now), /no matching fresh Dhan tick/);
  const freshTick = tick(112, now);
  const result = engine.applyTelegramUpdate([old], record, update, freshTick, now);
  assert.equal(result.status, "EXIT_APPLIED");
  assert.equal(result.trade.status, "CLOSED");
  assert.equal(result.trade.exitEvents.at(-1).price, 112);
});

test("dashboard inline JavaScript parses without syntax errors", () => {
  const html = fs.readFileSync(require("node:path").join(__dirname, "..", "index.html"), "utf8");
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length > 0, "dashboard must contain an inline script");
  const inline = scripts.map(match => match[1]).filter(source => source.trim()).at(-1);
  assert.ok(inline, "dashboard inline script must not be empty");
  try { new vm.Script(inline, { filename: "index.html:inline-script" }); } catch (error) { assert.fail(`Dashboard inline script syntax error: ${error.stack}`); }
});


test("blocks an entry when aggregate reserved capital would exceed INR 100000",()=>{
  const waiting=[0,1,2,3].map(i=>engine.createTrade({
    contract:{...contract,strike:26100+i*100,securityId:String(200+i)},
    profile:"NON_PREMIUM",mode:"RANGE",entryMin:100,entryMax:105,lots:4,
    createdAt:new Date(BASE_NOW).toISOString()
  }));
  const candidate=engine.createTrade({
    contract:{...contract,strike:27000,securityId:"999"},
    profile:"NON_PREMIUM",mode:"RANGE",entryMin:100,entryMax:105,lots:4,
    createdAt:new Date(BASE_NOW).toISOString()
  });
  const candidateTick={...tick(103,BASE_NOW),securityId:"999"};
  const result=engine.processTickForTrades([...waiting,candidate],candidateTick,BASE_NOW,new Map());
  assert.equal(result.trades[4].status,"BLOCKED_CAPITAL");
  assert.ok(result.risk.capitalReserved>100000);
});

test("blocks new entries after the INR 10000 daily loss limit is reached",()=>{
  const loss=nonPremium();
  loss.status="CLOSED";loss.entryPrice=100;loss.remainingQty=0;
  loss.exitEvents=[{label:"STOP LOSS",price:60,quantity:loss.totalQty,at:new Date(BASE_NOW).toISOString()}];
  const candidate=engine.createTrade({
    contract:{...contract,strike:27100,securityId:"998"},
    profile:"NON_PREMIUM",mode:"RANGE",entryMin:100,entryMax:105,lots:4,
    createdAt:new Date(BASE_NOW).toISOString()
  });
  const candidateTick={...tick(103,BASE_NOW),securityId:"998"};
  const result=engine.processTickForTrades([loss,candidate],candidateTick,BASE_NOW,new Map());
  assert.equal(result.trades[1].status,"BLOCKED_DAILY_LOSS");
  assert.ok(result.risk.dailyPnL<=-10000);
});

test("holds new entries until every already-open trade has a fresh matching tick",()=>{
  const active=nonPremium();
  engine.processTick(active,tick(103,BASE_NOW),BASE_NOW);
  const candidate=engine.createTrade({
    contract:{...contract,strike:27200,securityId:"997"},
    profile:"NON_PREMIUM",mode:"RANGE",entryMin:100,entryMax:105,lots:4,
    createdAt:new Date(BASE_NOW).toISOString()
  });
  const candidateTick={...tick(103,BASE_NOW),securityId:"997"};
  const held=engine.processTickForTrades([active,candidate],candidateTick,BASE_NOW,new Map());
  assert.equal(held.trades[1].status,"WAITING");
  assert.equal(held.trades[1].riskHoldReason,"WAITING_FOR_FRESH_TICKS_ON_ALL_OPEN_TRADES");
  const latest=new Map([["NSE_FNO|12345",tick(103,BASE_NOW)]]);
  const allowed=engine.processTickForTrades([active,candidate],candidateTick,BASE_NOW,latest);
  assert.equal(allowed.trades[1].status,"ACTIVE");
});

test("enforces weekday entry window from 09:20 through 15:14 IST",()=>{
  assert.equal(engine.isEntrySessionOpen(Date.UTC(2026,11,10,3,49,0)),false);
  assert.equal(engine.isEntrySessionOpen(Date.UTC(2026,11,10,3,50,0)),true);
  assert.equal(engine.isEntrySessionOpen(Date.UTC(2026,11,10,9,44,0)),true);
  assert.equal(engine.isEntrySessionOpen(Date.UTC(2026,11,10,9,45,0)),false);
  assert.equal(engine.isEntrySessionOpen(Date.UTC(2026,11,12,3,50,0)),false);
});


test("RE_ENTRY uses the newly CSV-resolved current contract rather than the expired contract",()=>{
  const old=nonPremium();old.status="CLOSED";old.remainingQty=0;old.sourceChannelId="channel-re";old.sourceSignalId="root-re";
  const freshContract={...contract,expiry:"2027-01-07",securityId:"54321"};
  const result=engine.applyTelegramUpdate([old],{channelId:"channel-re",rootMessageId:"root-re"},{
    type:"RE_ENTRY",updateId:"root-re:101",mode:"RANGE",entryMin:105,entryMax:110,contract:freshContract
  });
  assert.equal(result.status,"RE_ENTRY_QUEUED");
  assert.equal(result.trade.expiry,"2027-01-07");
  assert.equal(result.trade.securityId,"54321");
});


test("applies Premium SET_TARGETS update only with three increasing targets",()=>{
  const trade=premium();trade.sourceChannelId="c-target";trade.sourceSignalId="r-target";
  const result=engine.applyTelegramUpdate([trade],{channelId:"c-target",rootMessageId:"r-target"},{type:"SET_TARGETS",updateId:"r-target:1",targets:[115,125,140]});
  assert.equal(result.status,"SET_TARGETS_APPLIED");
  assert.deepEqual(trade.targets,[115,125,140]);
  assert.throws(()=>engine.applyTargetUpdate(trade,[120,110,130]),/three increasing values/);
});

test("applies PRICE_UPDATE to a waiting range but never changes an active entry",()=>{
  const trade=nonPremium();trade.sourceChannelId="c-price";trade.sourceSignalId="r-price";
  const result=engine.applyTelegramUpdate([trade],{channelId:"c-price",rootMessageId:"r-price"},{type:"PRICE_UPDATE",updateId:"r-price:1",value:{from:108,to:112}});
  assert.equal(result.status,"PRICE_UPDATE_APPLIED");
  assert.equal(trade.entryMin,108);assert.equal(trade.entryMax,112);
  engine.processTick(trade,tick(110,BASE_NOW),BASE_NOW);
  assert.equal(trade.status,"ACTIVE");
  assert.throws(()=>engine.applyTelegramUpdate([trade],{channelId:"c-price",rootMessageId:"r-price"},{type:"PRICE_UPDATE",updateId:"r-price:2",value:{from:109,to:113}}),/only before paper entry/);
});


test("later Telegram updates attach to the newest re-entry trade for the same root signal",()=>{
  const old=engine.createTrade({contract,profile:"PREMIUM",mode:"RANGE",entryMin:100,entryMax:105,stopLoss:90,targets:[110,120,130],lots:4,sourceChannelId:"channel-latest",sourceSignalId:"root-latest",createdAt:new Date(BASE_NOW).toISOString()});
  old.status="CLOSED";old.remainingQty=0;
  const re=engine.applyTelegramUpdate([old],{channelId:"channel-latest",rootMessageId:"root-latest"},{type:"RE_ENTRY",updateId:"root-latest:1",mode:"RANGE",entryMin:105,entryMax:110,contract:{...contract,expiry:"2027-01-07",securityId:"65432"}});
  const cancel=engine.applyTelegramUpdate(re.trades,{channelId:"channel-latest",rootMessageId:"root-latest"},{type:"CANCEL",updateId:"root-latest:2"});
  assert.equal(cancel.trade.id,"root-latest:1");
  assert.equal(cancel.trade.status,"CANCELLED");
  assert.equal(old.status,"CLOSED");
});


test("marks 15:15 time exit pending without inventing a price, then exits on next fresh tick",()=>{
  const trade=nonPremium();
  engine.processTick(trade,tick(103,BASE_NOW),BASE_NOW);
  const atClose=Date.UTC(2026,11,10,9,45,0);
  const pending=engine.markSessionExitPending([trade],atClose);
  assert.equal(pending.trades[0].status,"ACTIVE");
  assert.equal(pending.trades[0].timeExitPending,true);
  assert.equal(pending.trades[0].exitEvents.length,0);
  const nextDay=Date.UTC(2026,11,11,3,50,0);
  const exited=engine.processTick(trade,tick(101,nextDay),nextDay);
  assert.equal(exited.trade.status,"CLOSED");
  assert.equal(exited.trade.timeExitPending,false);
  assert.equal(exited.events[0].label,"TIME EXIT");
});
