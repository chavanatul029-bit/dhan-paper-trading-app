"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
require("../telegram_signal_parser.preview.js");
const parse = globalThis.DhanTelegramSignalParser.parseTelegramMessage;

test("classifies premium range and above entries", () => {
  assert.equal(parse("BUYING RANGE - 112 - 119").type, "ENTRY_RANGE");
  assert.equal(parse("BUY ABOVE - 185").type, "ENTRY_ABOVE");
});
test("classifies re-entry separately, including bare numeric range", () => {
  const r = parse("RE ENTRY - 80 - 88");
  assert.equal(r.type, "RE_ENTRY");
  assert.equal(r.entryMin, 80);
  assert.equal(r.entryMax, 88);
  assert.equal(parse("RE ENTRY").type, "RE_ENTRY_PENDING_DETAILS");
});
test("classifies modified SL and exit", () => {
  assert.equal(parse("Modify SL - 95").stopLoss, 95);
  assert.equal(parse("Exit at 152").price, 152);
  assert.equal(parse("Exit").type, "EXIT");
});
test("classifies target and SL details", () => {
  const r = parse("TARGET - 163, 185, 215\nSL - 110");
  assert.deepEqual(r.targets, [163, 185, 215]);
  assert.equal(r.stopLoss, 110);
});
test("status updates are not new entries", () => {
  for (const s of ["135 TO 140", "PRICE UPDATE", "First Target Achieved", "SAFE TRADERS START BOOKING PROFITS NOW"]) {
    assert.notEqual(parse(s).type, "ENTRY_RANGE");
    assert.notEqual(parse(s).type, "ENTRY_ABOVE");
    assert.notEqual(parse(s).type, "RE_ENTRY");
  }
});

test("SL hit is an exit, not an SL modification", () => {
  const r = parse("SL hit 134");
  assert.equal(r.type, "EXIT");
  assert.equal(r.price, 134);
});
test("targets do not absorb the SL value on the next line", () => {
  const r = parse("TARGET - 163, 185, 215\nSL - 110");
  assert.deepEqual(r.targets, [163, 185, 215]);
  assert.equal(r.stopLoss, 110);
});
