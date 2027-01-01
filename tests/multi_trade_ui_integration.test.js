const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

test("multi-trade UI starts only the isolated Preview feed manager", () => {
  assert.match(html, /async function startLocalMultiTradeFeed\(\)/);
  assert.match(html, /DhanMultiTradeFeedPreview\.createFeedManager/);
  assert.match(html, /localMultiTradeFeedManager\.start\(eligible,multiTradeWorkerUrl\)/);
  assert.match(html, /dhan-paper-backend-2026\.chavanatul029\.workers\.dev/);
});

test("multi-trade cloud sync polls revisions and pauses on conflict or loss", () => {
  assert.match(html, /async function pollMultiTradeCloud\(\)/);
  assert.match(html, /setInterval\(pollMultiTradeCloud,5000\)/);
  assert.match(html, /stopLocalMultiTradeFeed\(\);[\s\S]{0,180}CLOUD SYNC CONFLICT/);
  assert.match(html, /CLOUD SYNC LOST – FEED SAFETY STOP/);
});

test("Telegram auto-import and update polling are separate from the historical archive", () => {
  assert.match(html, /startMultiTradeTelegramPolling\(\)/);
  assert.match(html, /await importTelegramSignalsToPaperQueue\(true\)/);
  assert.match(html, /await processTelegramSignalUpdates\(true\)/);
  assert.match(html, /Historical archive is never imported/);
  assert.match(html, /receivedAt<MULTI_TRADE_SIGNAL_START_MS/);
  assert.match(html, /normalized\.profile=channelId===\"-1001628501495\"?\"PREMIUM\":\"NON_PREMIUM\"/);
});
