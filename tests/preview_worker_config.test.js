const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const config = fs.readFileSync(
  path.join(__dirname, "..", "preview", "wrangler.toml"),
  "utf8"
);

test("Preview Worker has an isolated service name and Durable Object binding", () => {
  assert.match(config, /^name = "dhan-paper-candidate"$/m);
  assert.match(config, /^main = "worker.js"$/m);
  assert.match(config, /name = "DHAN_LIVE_PREVIEW", class_name = "DhanLive"/);
  assert.ok(config.includes('new_sqlite_classes = ["DhanLive"]'));
  assert.doesNotMatch(config, /dhan-paper-backend-2026|dhan-paper-live-feed/);
});
