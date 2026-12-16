"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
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

const inProgress = globalThis.MultiIndexScanner.analyzeCandles(makeCandles(1), 5);
assert.equal(inProgress.count, 79);
assert.equal(inProgress.close, makeCandles(1)[78][4]);

const stale = globalThis.MultiIndexScanner.analyzeCandles(makeCandles(25), 5);
assert.equal(stale.bias, "STALE DATA");

const insufficient = globalThis.MultiIndexScanner.analyzeCandles(makeCandles(5).slice(-30), 5);
assert.equal(insufficient.bias, "DATA NOT READY");


const fixedNow = Date.parse("2026-12-16T12:00:00+05:30");
function makeFutureBars({ volumeEvery = 1, lastIndex = 32, includeUnfinished = false } = {}) {
  const bars = [];
  for (let i = 0; i <= lastIndex; i++) {
    const close = 100 + i * 0.2;
    const timestamp = new Date(Date.parse("2026-12-16T09:15:00+05:30") + i * 5 * 60000).toISOString();
    const volume = i % volumeEvery === 0 ? 1000 : 0;
    bars.push([timestamp, close - 0.05, close + 0.1, close - 0.1, close, volume, 0]);
  }
  if (includeUnfinished) {
    const timestamp = new Date(fixedNow - 2 * 60000).toISOString();
    bars.push([timestamp, 200, 201, 199, 200, 5000, 0]);
  }
  return bars;
}

const denseFuture = globalThis.MultiIndexScanner.evaluateFutureVwap(makeFutureBars({ volumeEvery: 1 }), fixedNow);
assert.equal(denseFuture.status, "READY");
assert.ok(denseFuture.positiveBars >= 17);
assert.ok(denseFuture.futureClose > denseFuture.vwap);

const sparseFuture = globalThis.MultiIndexScanner.evaluateFutureVwap(makeFutureBars({ volumeEvery: 3 }), fixedNow);
assert.equal(sparseFuture.status, "FUTURES VOLUME NOT READY");

const zeroVolumeFuture = globalThis.MultiIndexScanner.evaluateFutureVwap(
  makeFutureBars().map(row => [...row.slice(0, 5), 0, row[6]]), fixedNow
);
assert.equal(zeroVolumeFuture.status, "FUTURES VOLUME NOT READY");

const staleFuture = globalThis.MultiIndexScanner.evaluateFutureVwap(makeFutureBars({ lastIndex: 29 }), fixedNow);
assert.equal(staleFuture.status, "FUTURES DATA STALE");

const unfinishedIgnored = globalThis.MultiIndexScanner.evaluateFutureVwap(
  makeFutureBars({ includeUnfinished: true }), fixedNow
);
assert.equal(unfinishedIgnored.status, "READY");
assert.equal(unfinishedIgnored.futureClose, denseFuture.futureClose);

const priorSessionOnly = makeFutureBars().map(row => [
  new Date(Date.parse(row[0]) - 24 * 60 * 60000).toISOString(), ...row.slice(1)
]);
assert.equal(
  globalThis.MultiIndexScanner.evaluateFutureVwap(priorSessionOnly, fixedNow).status,
  "FUTURES VOLUME NOT READY"
);


test("breadth request failure is isolated and fails closed", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("simulated network outage"); };
  try {
    const result = await globalThis.MultiIndexScanner.fetchBreadth("BANKEX");
    assert.equal(result.valid, false);
    assert.equal(result.status, "BREADTH NOT READY");
    assert.match(result.reason, /BREADTH_REQUEST_FAILED/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const alignedBull = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "NIFTY", interval: 15, status: "BULLISH BIAS" },
  { index: "NIFTY", interval: 30, status: "BULLISH BIAS" }
], "NIFTY", "BULLISH");
assert.equal(alignedBull.valid, true);

const conflictingHigherTimeframe = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "NIFTY", interval: 15, status: "BULLISH BIAS" },
  { index: "NIFTY", interval: 30, status: "BEARISH BIAS" }
], "NIFTY", "BULLISH");
assert.equal(conflictingHigherTimeframe.valid, false);
assert.equal(conflictingHigherTimeframe.reason, "15M_30M_DIRECTION_NOT_ALIGNED");

const missingHigherTimeframe = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "NIFTY", interval: 15, status: "BULLISH BIAS" }
], "NIFTY", "BULLISH");
assert.equal(missingHigherTimeframe.valid, false);
assert.equal(missingHigherTimeframe.reason, "15M_30M_DATA_NOT_READY");

const gatedSummary = globalThis.MultiIndexScanner.countGatedSetups([
  { index: "NIFTY", interval: 5, signalStatus: "GATED • CE SETUP" },
  { index: "BANKNIFTY", interval: 5, signalStatus: "GATED • PE SETUP" },
  { index: "FINNIFTY", interval: 5, signalStatus: "WAIT • OFFICIAL BREADTH MISSING" },
  { index: "SENSEX", interval: 10, signalStatus: "GATED • CE SETUP" },
  { index: "BANKEX", interval: 5, signalStatus: "PRELIMINARY • BUY PE" }
]);
assert.equal(gatedSummary, 2, "Summary counts only current gated 5-minute CE/PE setups");

console.log("Multi-index scanner freshness and futures VWAP quality tests passed.");
