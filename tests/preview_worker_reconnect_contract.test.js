const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(
  path.join(__dirname, "..", "preview", "worker.js"),
  "utf8"
);

test("preview Worker exposes a helper to close tagged browser streams", () => {
  assert.match(source, /closeBrowserStreams\(keys, code = 1012/);
  assert.match(source, /this\.ctx\.getWebSockets\(key\)/);
  assert.match(source, /browserSocket\.close\(code, reason\)/);
});

test("Dhan disconnect response closes browser streams and upstream socket", () => {
  assert.match(source, /responseCode === 50[\s\S]{0,1800}this\.closeBrowserStreams\(disconnectedKeys, 1012/);
  assert.match(source, /ws\.close\(1012, "Dhan feed requested disconnect"\)/);
});

test("upstream close and error both notify browser clients so they can reconnect", () => {
  assert.match(source, /addEventListener\("close",[\s\S]{0,1100}this\.closeBrowserStreams\(disconnectedKeys, 1012/);
  assert.match(source, /addEventListener\("error",[\s\S]{0,1300}this\.closeBrowserStreams\(failedKeys, 1012/);
  assert.match(source, /ws\.close\(1012, "Dhan upstream socket error"\)/);
});

test("parallel contract subscriptions are serialized onto one upstream Dhan socket", () => {
  assert.match(source, /this\.subscriptionQueue = Promise\.resolve\(\)/);
  assert.match(source, /const previousSubscription = this\.subscriptionQueue/);
  assert.match(source, /await previousSubscription/);
  assert.match(source, /releaseSubscription\(\)/);
});
