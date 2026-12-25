const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const context = { Date, Math, Number, String, Array, Object, Error };
vm.createContext(context);
vm.runInContext(fs.readFileSync("multi_trade_engine.preview.js", "utf8"), context);
const Engine = context.DhanMultiTradeEngine;
const today = new Date(2026, 11, 25, 12).getTime();
const rows = [
  {SEM_TRADING_SYMBOL:"NIFTY-30DEC2026-26000-CE",SEM_OPTION_TYPE:"CE",SEM_STRIKE_PRICE:"26000",SEM_EXPIRY_FLAG:"W",SEM_SMST_SECURITY_ID:"12345",SEM_LOT_UNITS:"65",SEM_EXPIRY_DATE:"30-12-2026",SEM_SEGMENT:"NSE_FNO"},
  {SEM_TRADING_SYMBOL:"BANKNIFTY-31DEC2026-60000-PE",SEM_OPTION_TYPE:"PE",SEM_STRIKE_PRICE:"60000",SEM_EXPIRY_FLAG:"M",SEM_SMST_SECURITY_ID:"23456",SEM_LOT_UNITS:"30",SEM_EXPIRY_DATE:"31-12-2026",SEM_SEGMENT:"NSE_FNO"},
  {SEM_TRADING_SYMBOL:"NIFTY-01DEC2026-26000-CE",SEM_OPTION_TYPE:"CE",SEM_STRIKE_PRICE:"26000",SEM_EXPIRY_FLAG:"W",SEM_SMST_SECURITY_ID:"99999",SEM_LOT_UNITS:"65",SEM_EXPIRY_DATE:"01-12-2026",SEM_SEGMENT:"NSE_FNO"}
];
test("resolves earliest future weekly NIFTY contract from CSV", () => {
  const c = Engine.resolveContractFromCsv(rows, {symbol:"NIFTY",strike:26000,option:"CE"}, today);
  assert.equal(c.securityId, "12345"); assert.equal(c.lotSize, 65); assert.equal(c.expiry, "2026-12-30");
});
test("resolves monthly BANK NIFTY contract from CSV", () => {
  const c = Engine.resolveContractFromCsv(rows, {symbol:"BANK NIFTY",strike:60000,option:"PE"}, today);
  assert.equal(c.securityId, "23456"); assert.equal(c.expiryFlag, "M");
});
test("rejects unknown instrument rather than guessing", () => {
  assert.throws(() => Engine.resolveContractFromCsv(rows, {symbol:"NIFTY",strike:27000,option:"CE"}, today), /No future CSV-verified contract/);
});
test("rejects missing CSV and malformed signal", () => {
  assert.throws(() => Engine.resolveContractFromCsv([], {}, today), /CSV is not loaded/);
  assert.throws(() => Engine.resolveContractFromCsv(rows, {symbol:"NIFTY",strike:26000,option:"XX"}, today), /incomplete or invalid/);
});

test("normalizes the actual Telegram Reader BUYING RANGE payload", () => {
  const s = Engine.normalizeTelegramSignal({
    symbol:"BANK NIFTY", strike:60000, option:"PE",
    entry:{type:"BUYING RANGE",low:210,high:225}
  });
  assert.equal(s.mode,"RANGE"); assert.equal(s.entryMin,210); assert.equal(s.entryMax,225);
  assert.equal(s.profile,"NON_PREMIUM");
});
test("normalizes Premium BUY ABOVE payload and its levels", () => {
  const s = Engine.normalizeTelegramSignal({
    symbol:"NIFTY", strike:26000, option:"CE",
    entry:{type:"BUY ABOVE",price:180},
    stop_loss:150, targets:[210,230,250]
  });
  assert.equal(s.mode,"ABOVE"); assert.equal(s.entryMin,180);
  assert.equal(s.stopLoss,150); assert.deepEqual(s.targets,[210,230,250]);
  assert.equal(s.profile,"PREMIUM");
});
test("rejects Telegram signal with missing/invalid entry payload", () => {
  assert.throws(() => Engine.normalizeTelegramSignal({symbol:"NIFTY",strike:26000,option:"CE"}), /BUYING RANGE or BUY ABOVE/);
  assert.throws(() => Engine.normalizeTelegramSignal({symbol:"NIFTY",strike:26000,option:"CE",entry:{type:"BUYING RANGE",low:220,high:200}}), /invalid/);
});

test("blocks a second live trade from the same Telegram channel", () => {
  const contract = Engine.resolveContractFromCsv(rows, {symbol:"NIFTY",strike:26000,option:"CE"}, today);
  const first = Engine.createTrade({contract, profile:"NON_PREMIUM", mode:"ABOVE", entryMin:100, lots:1, sourceChannelId:"-1001628501495", sourceSignalId:"root-1"});
  const second = Engine.createTrade({contract:{...contract, strike:26050, securityId:"12346"}, profile:"NON_PREMIUM", mode:"ABOVE", entryMin:100, lots:1, sourceChannelId:"-1001628501495", sourceSignalId:"root-2"});
  assert.throws(() => Engine.addTrade([first], second), /channel already has/);
});
test("blocks same-contract duplicates but permits a different channel", () => {
  const contract = Engine.resolveContractFromCsv(rows, {symbol:"NIFTY",strike:26000,option:"CE"}, today);
  const first = Engine.createTrade({contract, profile:"NON_PREMIUM", mode:"ABOVE", entryMin:100, lots:1, sourceChannelId:"A"});
  const duplicate = Engine.createTrade({contract, profile:"NON_PREMIUM", mode:"ABOVE", entryMin:100, lots:1, sourceChannelId:"B"});
  assert.throws(() => Engine.addTrade([first], duplicate), /exact contract/);
});
