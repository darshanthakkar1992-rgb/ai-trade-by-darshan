"use strict";

const assert = require("node:assert/strict");
require("../market-math.js");
globalThis.MarketMath = {
  ema: (_values, period) => period === 20 ? 101 : 100,
  rsi: () => 60,
  macd: () => ({ hist: 1 }),
  adx: () => 20
};
require("../multi-market-scanner.js");

function makeCandles(lastAgeMinutes = 5) {
  const now = Date.now();
  const lastStart = now - lastAgeMinutes * 60000;
  return Array.from({ length: 80 }, (_, index) => {
    const close = 100 + index * 0.02;
    const timestamp = new Date(lastStart - (79 - index) * 5 * 60000).toISOString();
    return [timestamp, close - 0.01, close + 0.05, close - 0.05, close, 1000, 0];
  });
}

const fresh = globalThis.MultiIndexScanner.analyzeCandles(makeCandles(5), 5);
assert.equal(fresh.bias, "BULLISH BIAS");
assert.equal(fresh.count, 80);

const stale = globalThis.MultiIndexScanner.analyzeCandles(makeCandles(25), 5);
assert.equal(stale.bias, "STALE DATA");

const insufficient = globalThis.MultiIndexScanner.analyzeCandles(makeCandles(5).slice(-30), 5);
assert.equal(insufficient.bias, "DATA NOT READY");

console.log("Multi-index scanner freshness tests passed.");
