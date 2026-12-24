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

// Live scanner target selection must expand with verified trend strength,
// while a merely qualifying directional bias retains the conservative floor.
const strongBullContext = {
  rsi: 63,
  biasDiagnostics: {
    closeAboveEma20: true, ema20AboveEma50: true, macdBullish: true, adx: 32
  },
  futuresAligned: true, futuresVolumeOK: true, breadthAligned: true
};
const strongBullish = analyze(bullishRows, "BULLISH", { trendContext: strongBullContext });
assert.equal(strongBullish.valid, true, JSON.stringify(strongBullish));
assert.equal(strongBullish.rewardRisk, 2.5);
assert.ok(strongBullish.target - strongBullish.entry > bullish.target - bullish.entry);

const moderateBullish = analyze(bullishRows, "BULLISH", {
  trendContext: {
    rsi: 57,
    biasDiagnostics: {
      closeAboveEma20: true, ema20AboveEma50: true, macdBullish: true, adx: 20
    },
    futuresAligned: false, futuresVolumeOK: false, breadthAligned: false
  }
});
assert.equal(moderateBullish.rewardRisk, 1.75);

const strongBearContext = {
  rsi: 38,
  biasDiagnostics: {
    closeBelowEma20: true, ema20BelowEma50: true, macdBearish: true, adx: 31
  },
  futuresAligned: true, futuresVolumeOK: true, breadthAligned: true
};
const strongBearish = analyze(bearishRows, "BEARISH", { trendContext: strongBearContext });
assert.equal(strongBearish.valid, true, JSON.stringify(strongBearish));
assert.equal(strongBearish.rewardRisk, 2.5);
assert.ok(bearish.entry - bearish.target < strongBearish.entry - strongBearish.target);

assert.equal(analyze(candles("BULLISH"), "BEARISH").valid, false);
assert.equal(analyze([], "BULLISH").reason, "PRICE_ACTION_HISTORY_NOT_READY");
const timed = candles("BULLISH");
const lastStart = Date.parse(timed.at(-1)[0]);
assert.equal(analyze(timed, "BULLISH", { now: lastStart + 5 * 60000 - 1 }).reason, "COMPLETED_CANDLE_HISTORY_NOT_READY");
console.log("Multi-index price-action tests passed.");

const sessionNow = Date.parse("2026-12-15T06:00:00.000Z"); // 11:30 IST
const bullishPdlConfirmed = analyze(bullishRows, "BULLISH", {
  now: sessionNow,
  previousSessionLevels: { date: "2026-12-14", high: 120, low: 101 }
});
assert.equal(bullishPdlConfirmed.valid, true, JSON.stringify(bullishPdlConfirmed));
const bullishPdlPending = analyze(bullishRows, "BULLISH", {
  now: sessionNow,
  previousSessionLevels: { date: "2026-12-14", high: 120, low: 101.5 }
});
assert.equal(bullishPdlPending.valid, false);
assert.equal(bullishPdlPending.reason, "PDL_RECLAIM_RETEST_REQUIRED");

const bearishPdhConfirmed = analyze(bearishRows, "BEARISH", {
  now: sessionNow,
  previousSessionLevels: { date: "2026-12-14", high: 98.5, low: 80 }
});
assert.equal(bearishPdhConfirmed.valid, true, JSON.stringify(bearishPdhConfirmed));
const bearishPdhPending = analyze(bearishRows, "BEARISH", {
  now: sessionNow,
  previousSessionLevels: { date: "2026-12-14", high: 97, low: 80 }
});
assert.equal(bearishPdhPending.valid, false);
assert.equal(bearishPdhPending.reason, "PDH_REJECTION_RETEST_REQUIRED");
assert.equal(analyze(bullishRows, "BULLISH", {
  now: sessionNow,
  previousSessionLevels: { date: "2026-12-15", high: 120, low: 101 }
}).reason, "PREVIOUS_SESSION_LEVELS_INVALID");

