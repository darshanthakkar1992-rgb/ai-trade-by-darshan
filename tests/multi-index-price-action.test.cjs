"use strict";

const assert = require("node:assert/strict");
require("../multi-index-price-action.js");
const analyze = globalThis.MultiIndexPriceAction.analyze;

function candles(side) {
  const rows = Array.from({ length: 24 }, (_, i) => [
    new Date(Date.UTC(2026, 11, 15, 4, i * 5)).toISOString(), 100, 101, 99, 100, 1000
  ]);
  if (side === "BULLISH") {
    rows[21] = [rows[21][0], 100.5, 103, 100.4, 102.5, 1000];
    rows[22] = [rows[22][0], 101.02, 101.05, 100.9, 101.02, 1000];
    rows[23] = [rows[23][0], 101.06, 101.3, 101.04, 101.2, 1000];
  } else {
    rows[21] = [rows[21][0], 99.5, 99.6, 97, 97.5, 1000];
    rows[22] = [rows[22][0], 98.4, 98.9, 98.2, 98.4, 1000];
    rows[23] = [rows[23][0], 98.3, 98.4, 98.0, 98.1, 1000];
  }
  return rows;
}

const bullishRows = candles("BULLISH");
const bullish = analyze(bullishRows, "BULLISH");
assert.equal(bullish.valid, true, JSON.stringify(bullish));
assert.equal(bullish.rewardRisk, 1.5);
assert.ok(bullish.riskPct <= 1);

// MultiIndexScanner supplies normalized candle objects, not Upstox arrays.
// Both supported input shapes must produce the identical price-action plan.
const bullishObjectRows = bullishRows.map(([timestamp, open, high, low, close]) =>
  ({ timestamp, open, high, low, close })
);
assert.deepEqual(analyze(bullishObjectRows, "BULLISH"), bullish);

const bearishRows = candles("BEARISH");
const bearish = analyze(bearishRows, "BEARISH");
assert.equal(bearish.valid, true, JSON.stringify(bearish));
assert.equal(bearish.rewardRisk, 1.5);
assert.ok(bearish.riskPct <= 1);
const bearishObjectRows = bearishRows.map(([timestamp, open, high, low, close]) =>
  ({ timestamp, open, high, low, close })
);
assert.deepEqual(analyze(bearishObjectRows, "BEARISH"), bearish);
assert.equal(analyze(candles("BULLISH"), "BEARISH").valid, false);
assert.equal(analyze([], "BULLISH").reason, "PRICE_ACTION_HISTORY_NOT_READY");
const timed = candles("BULLISH");
const lastStart = Date.parse(timed.at(-1)[0]);
assert.equal(analyze(timed, "BULLISH", { now: lastStart + 5 * 60000 - 1 }).reason, "COMPLETED_CANDLE_HISTORY_NOT_READY");
console.log("Multi-index price-action tests passed.");
