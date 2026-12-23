"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(
  path.join(__dirname, "..", "dashboard-layout.js"),
  "utf8"
);

test("live Market Overview sparklines include the latest validated quote", () => {
  assert.match(source, /const sparklineCandles = candles\.slice\(\);/);
  assert.match(
    source,
    /if \(scannerMode === "live" && price != null && Number\.isFinite\(price\) && price > 0\) \{\s*sparklineCandles\.push\(\{ close: price \}\);\s*\}/
  );
  assert.match(
    source,
    /return \{ index, price, priceLabel, change, trend, candles: sparklineCandles,/
  );
});
