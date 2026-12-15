"use strict";

const assert = require("node:assert/strict");
require("../multi-index-price-action.js");
const analyze = globalThis.MultiIndexPriceAction.analyze;

function candles(side) {
  const rows = Array.from({ length: 23 }, (_, i) => [
    new Date(Date.UTC(2026, 11, 15, 4, i * 5)).toISOString(), 100, 101, 99, 100, 1000
  ]);
  if (side === "BULLISH") {
    rows[20] = [rows[20][0], 100.5, 103, 100.4, 102.5, 1000];
    rows[21] = [rows[21][0], 102, 102.2, 100.8, 101.5, 1000];
    rows[22] = [rows[22][0], 101.6, 103, 101.4, 102.8, 1000];
  } else {
    rows[20] = [rows[20][0], 99.5, 99.6, 97, 97.5, 1000];
    rows[21] = [rows[21][0], 98, 99.2, 97.8, 98.5, 1000];
    rows[22] = [rows[22][0], 98.4, 98.5, 96.8, 97, 1000];
  }
  return rows;
}

assert.equal(analyze(candles("BULLISH"), "BULLISH").valid, true);
assert.equal(analyze(candles("BEARISH"), "BEARISH").valid, true);
assert.equal(analyze(candles("BULLISH"), "BEARISH").valid, false);
assert.equal(analyze([], "BULLISH").reason, "PRICE_ACTION_HISTORY_NOT_READY");
console.log("Multi-index price-action tests passed.");
