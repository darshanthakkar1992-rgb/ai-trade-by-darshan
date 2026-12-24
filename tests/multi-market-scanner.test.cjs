"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const scannerSource = fs.readFileSync("multi-market-scanner.js", "utf8");
const workerSource = fs.readFileSync("cloudflare/worker.js", "utf8");
require("../market-math.js");
require("../dashboard-market-levels.js");
require("../multi-index-price-action.js");
let relativeVolumeFixture = {
  available: true, volumeOK: true, averageVolume: 2700, latestVolume: 1000,
  comparisonVolume: 3000, windowMinutes: 15, historicalSamples: 3
};
let relativeVolumeOptions = null;
globalThis.MarketMath = {
  ema: (_values, period) => period === 20 ? 101 : 100,
  rsi: () => 60,
  macd: () => ({ hist: 1 }),
  adx: () => 20,
  evaluateIntradayRelativeVolume: (_candles, _now, options) => {
    relativeVolumeOptions = options || null;
    return relativeVolumeFixture;
  }
};
require("../multi-market-scanner.js");

const FIXED_NOW = Date.parse("2026-12-16T10:00:00+05:30");

test("option expiry classifier distinguishes weekly dates from each month's last listed expiry", () => {
  const scanner = globalThis.MultiIndexScanner;
  const listed = [
    "2026-12-24", "2026-12-29", "2027-01-05",
    "2027-01-12", "2027-01-19", "2027-01-25"
  ];
  assert.equal(scanner.classifyOptionExpiry("2026-12-24", listed), "WEEKLY");
  assert.equal(scanner.classifyOptionExpiry("2026-12-29", listed), "MONTHLY");
  assert.equal(scanner.classifyOptionExpiry("2027-01-19", listed), "WEEKLY");
  assert.equal(scanner.classifyOptionExpiry("2027-01-25", listed), "MONTHLY");
  assert.equal(scanner.formatOptionExpiryCoverage([
    { expiryType: "MONTHLY" }, { expiryType: "MONTHLY" }
  ]), "MONTHLY");
  assert.equal(scanner.formatOptionExpiryCoverage([
    { expiryType: "WEEKLY" }, { expiryType: "MONTHLY" }
  ]), "MONTHLY + WEEKLY");
  assert.equal(scanner.classifyOptionExpiry("2027-02-01", listed), "UNVERIFIED");
});

test("live scanner requests the two nearest listed expiries before fallback selectors", () => {
  const start = scannerSource.indexOf("async function fetchOptionStatus(index, expectedSpot)");
  const end = scannerSource.indexOf("async function runPool", start);
  assert.ok(start >= 0 && end > start, "option status selector function must exist");
  const body = scannerSource.slice(start, end);
  assert.ok(body.includes('fetchPair(["nearest_expiry", "next_expiry"])'));
  assert.ok(body.indexOf('fetchPair(["nearest_expiry", "next_expiry"])') <
    body.indexOf('fetchPair(["current_month", "next_month"])'));
  assert.doesNotMatch(body, /fetchPair\(\["current_week", "next_week"\]\)/);
  assert.match(body, /const coverage = formatOptionExpiryCoverage\(available\);/);
});

test("live scan summary clearly describes 60-row technical readiness, not scan progress", () => {
  assert.match(scannerSource, /\/60 timeframes with valid technical bias/);
});

test("futures VWAP direction is resolved against each candidate timeframe, not the 5-minute spot bias", () => {
  const scanner = globalThis.MultiIndexScanner;
  const ready = {
    status: "FUTURES VWAP READY",
    futureClose: 99,
    vwap: 100,
    receivedAt: new Date(FIXED_NOW).toISOString()
  };
  assert.equal(scanner.futureStatusForSide(ready, "BEARISH"), "BEARISH VWAP CONFIRM");
  assert.equal(scanner.futureStatusForSide(ready, "BULLISH"), "FUTURES DIRECTION CONFLICT");
  assert.equal(scanner.futureStatusForSide({ ...ready, futureClose: 101 }, "BULLISH"), "BULLISH VWAP CONFIRM");
  assert.equal(scanner.futureStatusForSide(ready, null), "FUTURES VWAP READY");
  assert.equal(scanner.futureStatusForSide({
    ...ready, relativeVolumeAvailable: false,
    relativeVolumeReason: "INSUFFICIENT_SAME_TIME_VOLUME_HISTORY"
  }, "BEARISH"), "FUTURES RELATIVE VOLUME NOT READY • INSUFFICIENT_SAME_TIME_VOLUME_HISTORY");
  assert.equal(scanner.futureStatusForSide({
    ...ready, volumeOK: false
  }, "BEARISH"), "BEARISH VWAP CONFIRM • VOLUME BELOW AVERAGE");
  assert.equal(scanner.futureStatusForSide({
    ...ready, futureClose: 101, volumeOK: false
  }, "BULLISH"), "BULLISH VWAP CONFIRM • VOLUME BELOW AVERAGE");
  assert.equal(scanner.futureStatusForSide({
    ...ready, futureClose: 101, volumeOK: false
  }, "BEARISH"), "FUTURES DIRECTION CONFLICT");
  assert.equal(scanner.futureStatusForSide({
    ...ready, status: "FUTURES VOLUME BELOW AVERAGE"
  }, "BEARISH"), "FUTURES VOLUME BELOW AVERAGE");
  assert.equal(scanner.futureStatusForSide({
    ...ready, vwap: null
  }, "BEARISH"), "FUTURES VWAP DATA NOT READY");
});

test("futures feed fetch retains VWAP and future close without borrowing the 5-minute spot direction", () => {
  const start = scannerSource.indexOf("async function fetchFutureConfirmation(index, expectedSpot)");
  const end = scannerSource.indexOf("function futureStatusForSide", start);
  assert.ok(start >= 0 && end > start);
  const body = scannerSource.slice(start, end);
  assert.doesNotMatch(body, /spotBias/);
  assert.match(body, /status: "FUTURES VWAP READY"/);
  assert.match(body, /vwap: quality\.vwap/);
  assert.match(body, /futureClose: quality\.futureClose/);
  assert.match(scannerSource, /futureStatusForSide\(futuresData, side\)/);
  assert.match(scannerSource, /windowBars: 3/);
  assert.match(scannerSource, /FUTURES VOLUME BELOW AVERAGE\|FUTURES RELATIVE VOLUME NOT READY/);
});

test("live BUY candidates expire when their option-chain validation is older than two minutes", () => {
  const fresh = {
    interval: 5,
    lastCandleAt: new Date(FIXED_NOW - 5 * 60000).toISOString(),
    signalStatus: "BUY CE",
    optionAnalysis: {
      action: "PRELIMINARY_CANDIDATE",
      validatedAt: new Date(FIXED_NOW - 30000).toISOString()
    }
  };
  const stale = {
    interval: 5,
    lastCandleAt: new Date(FIXED_NOW - 5 * 60000).toISOString(),
    signalStatus: "BUY PE",
    optionAnalysis: {
      action: "PRELIMINARY_CANDIDATE",
      validatedAt: new Date(FIXED_NOW - 121000).toISOString()
    }
  };
  assert.equal(globalThis.MultiIndexScanner.isFreshSignalCandidate(fresh, FIXED_NOW), true);
  assert.equal(globalThis.MultiIndexScanner.isFreshSignalCandidate(stale, FIXED_NOW), false);
  assert.equal(globalThis.MultiIndexScanner.countGatedSetups([fresh, stale], FIXED_NOW), 1);
});
test("progressively forwards each fresh BUY candidate to the paper monitor once per candle and contract", () => {
  const original = globalThis.MultiIndexPaperTrading;
  const calls = [];
  globalThis.MultiIndexPaperTrading = {
    onScanProgress: (rows, meta) => calls.push({ rows, meta })
  };
  try {
    const notified = new Set();
    const row = {
      index: "NIFTY", interval: 5, lastCandleAt: new Date(FIXED_NOW - 5 * 60000).toISOString(),
      signalStatus: "BUY CE",
      optionAnalysis: {
        action: "PRELIMINARY_CANDIDATE",
        validatedAt: new Date(FIXED_NOW).toISOString(),
        contract: { instrumentKey: "NSE_FO|NIFTY_25800_CE" }
      }
    };
    const rows = [row];
    assert.equal(globalThis.MultiIndexScanner.publishPaperCandidateProgress(
      rows, notified, "EARLY TIMEFRAME SIGNAL AVAILABLE", FIXED_NOW
    ), 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].meta.complete, false);
    assert.equal(calls[0].meta.historical, false);
    assert.equal(calls[0].rows, rows);
    assert.equal(globalThis.MultiIndexScanner.publishPaperCandidateProgress(
      rows, notified, "EARLY TIMEFRAME SIGNAL AVAILABLE", FIXED_NOW + 1000
    ), 0);
    assert.equal(calls.length, 1);

    const nextContract = {
      ...row,
      optionAnalysis: {
        ...row.optionAnalysis,
        contract: { instrumentKey: "NSE_FO|NIFTY_25900_CE" }
      }
    };
    assert.equal(globalThis.MultiIndexScanner.publishPaperCandidateProgress(
      [nextContract], notified, "NEW CONTRACT CANDIDATE", FIXED_NOW + 2000
    ), 1);
    assert.equal(calls.length, 2);
  } finally {
    if (original === undefined) delete globalThis.MultiIndexPaperTrading;
    else globalThis.MultiIndexPaperTrading = original;
  }
});

const IST_TEST_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});
function previousCashBarStart(timestamp) {
  const candidate = timestamp - 5 * 60000;
  const p = Object.fromEntries(IST_TEST_FORMATTER.formatToParts(new Date(candidate)).map(x => [x.type, x.value]));
  const minute = Number(p.hour) * 60 + Number(p.minute);
  if (["Sat", "Sun"].includes(p.weekday) || minute < 555) {
    const day = new Date(candidate - 24 * 60 * 60000);
    while (true) {
      const q = Object.fromEntries(IST_TEST_FORMATTER.formatToParts(day).map(x => [x.type, x.value]));
      if (!["Sat", "Sun"].includes(q.weekday)) break;
      day.setTime(day.getTime() - 24 * 60 * 60000);
    }
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(day);
    return Date.parse(date + "T15:25:00+05:30");
  }
  return candidate;
}
function make240mCashCandles(count = 59) {
  const timestamps = [];
  let cursor = Date.parse("2026-12-16T09:15:00+05:30");
  const weekdayFormatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", weekday: "short"
  });
  while (timestamps.length < count) {
    const weekday = weekdayFormatter.format(new Date(cursor));
    if (!["Sat", "Sun"].includes(weekday)) timestamps.push(cursor);
    cursor -= 24 * 60 * 60 * 1000;
  }
  timestamps.reverse();
  return timestamps.map((timestamp, index) => {
    const close = 100 + index * 0.02;
    return [new Date(timestamp).toISOString(), close - 0.01, close + 0.05, close - 0.05, close, 1000, 0];
  });
}

function makeCandles(lastAgeMinutes = 5) {
  const times = [FIXED_NOW - lastAgeMinutes * 60000];
  while (times.length < 80) times.push(previousCashBarStart(times[times.length - 1]));
  times.reverse();
  return times.map((timestamp, index) => {
    const close = 100 + index * 0.02;
    return [new Date(timestamp).toISOString(), close - 0.01, close + 0.05, close - 0.05, close, 1000, 0];
  });
}

const fourHourNow = Date.parse("2026-12-16T16:00:00+05:30");
const fourHour59 = globalThis.MultiIndexScanner.analyzeCandles(
  make240mCashCandles(59), 240, { now: fourHourNow }
);
assert.equal(fourHour59.count, 59);
assert.equal(fourHour59.bias, "BULLISH BIAS",
  "59 completed cash-session 240m candles are enough to calculate EMA50, RSI14, MACD and ADX14");
const fourHour49 = globalThis.MultiIndexScanner.analyzeCandles(
  make240mCashCandles(49), 240, { now: fourHourNow }
);
assert.equal(fourHour49.bias, "DATA NOT READY",
  "240m data must still be blocked below the 50-bar EMA warm-up");

const beforeFirst60mClose = Date.parse("2026-12-18T09:47:00+05:30");
const waiting60m = globalThis.MultiIndexScanner.analyzeCandles(
  make240mCashCandles(60), 60, { now: beforeFirst60mClose }
);
assert.equal(waiting60m.bias, "WAITING FOR FIRST COMPLETED CANDLE");
assert.match(waiting60m.reason, /FIRST_60M_CANDLE_COMPLETES_AT_10:15 am_IST/);
const missing60mAfterClose = globalThis.MultiIndexScanner.analyzeCandles(
  make240mCashCandles(60), 60, { now: Date.parse("2026-12-18T10:20:00+05:30") }
);
assert.equal(missing60mAfterClose.bias, "STALE DATA",
  "once the first 60m candle should have completed, an absent fresh candle is stale");

const beforeFirstHigherTimeframeClose = Date.parse("2026-12-18T10:35:00+05:30");
const waiting120m = globalThis.MultiIndexScanner.analyzeCandles(
  make240mCashCandles(60), 120, { now: beforeFirstHigherTimeframeClose }
);
assert.equal(waiting120m.bias, "WAITING FOR FIRST COMPLETED CANDLE");
assert.match(waiting120m.reason, /FIRST_120M_CANDLE_COMPLETES_AT_/);
const waiting240m = globalThis.MultiIndexScanner.analyzeCandles(
  make240mCashCandles(59), 240, { now: beforeFirstHigherTimeframeClose }
);
assert.equal(waiting240m.bias, "WAITING FOR FIRST COMPLETED CANDLE");
assert.match(waiting240m.reason, /FIRST_240M_CANDLE_COMPLETES_AT_/);
const missing120mAfterClose = globalThis.MultiIndexScanner.analyzeCandles(
  make240mCashCandles(60), 120, { now: Date.parse("2026-12-18T11:20:00+05:30") }
);
assert.equal(missing120mAfterClose.bias, "STALE DATA",
  "once the first 120m candle should have completed, an absent fresh candle is stale");

const oneMinuteNow = Date.parse("2026-12-23T11:02:25+05:30");
const oneMinuteLastStart = Date.parse("2026-12-23T11:00:00+05:30");
const oneMinuteBars = Array.from({ length: 80 }, (_, index) => {
  const timestamp = oneMinuteLastStart - (79 - index) * 60000;
  const close = 100 + index * 0.02;
  return [
    new Date(timestamp).toISOString(),
    close - 0.01, close + 0.05, close - 0.05, close, 1000, 0
  ];
});
const oneMinuteFresh = globalThis.MultiIndexScanner.analyzeCandles(
  oneMinuteBars, 1, { now: oneMinuteNow }
);
assert.equal(oneMinuteFresh.bias, "BULLISH BIAS",
  "a completed 11:00 one-minute candle is only 85 seconds old at 11:02:25");
assert.equal(globalThis.MultiIndexScanner.isFreshCandleRow({
  interval: 1, lastCandleAt: new Date(oneMinuteLastStart).toISOString()
}, oneMinuteNow), true);
assert.equal(globalThis.MultiIndexScanner.isFreshCandleRow({
  interval: 1, lastCandleAt: new Date(oneMinuteLastStart).toISOString()
}, Date.parse("2026-12-23T11:03:01+05:30")), false,
  "the same candle becomes stale more than two minutes after its close");

const fresh = globalThis.MultiIndexScanner.analyzeCandles(makeCandles(5), 5, { now: FIXED_NOW });
assert.equal(fresh.bias, "BULLISH BIAS");
assert.equal(fresh.count, 80);

const inProgress = globalThis.MultiIndexScanner.analyzeCandles(makeCandles(1), 5, { now: FIXED_NOW });
assert.equal(inProgress.count, 79);
assert.equal(inProgress.close, makeCandles(1)[78][4]);

const stale = globalThis.MultiIndexScanner.analyzeCandles(makeCandles(25), 5, { now: FIXED_NOW });
assert.equal(stale.bias, "STALE DATA");

const insufficient = globalThis.MultiIndexScanner.analyzeCandles(makeCandles(5).slice(-30), 5, { now: FIXED_NOW });
assert.equal(insufficient.bias, "DATA NOT READY");
assert.equal(insufficient.candles.length, 30,
  "validated historical candles remain available for PDH/PDL even when indicator warm-up is incomplete");
assert.equal(stale.candles.length, 80,
  "stale signal status must not discard independently useful historical context");
assert.equal(typeof globalThis.MultiIndexScanner.warmOverview, "function",
  "the dashboard can warm its six primary index feeds before full scanner validation starts");


// Historical/offline review may use the last completed candles, but the live path
// must continue to reject the same out-of-session snapshot as stale.
const historical = globalThis.MultiIndexScanner.analyzeCandles(makeCandles(25), 5, { historical: true, now: FIXED_NOW });
assert.equal(historical.bias, "BULLISH BIAS");
assert.equal(historical.count, 80);
assert.ok(Number.isFinite(Date.parse(historical.lastCandleAt)));

const tooOldHistorical = globalThis.MultiIndexScanner.analyzeCandles(
  makeCandles(8 * 24 * 60), 5, { historical: true, now: FIXED_NOW }
);
assert.equal(tooOldHistorical.bias, "HISTORICAL DATA TOO OLD");
assert.equal(typeof globalThis.MultiIndexScanner.startHistorical, "function");
assert.equal(globalThis.MultiIndexScanner.getMode(), "idle");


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
assert.equal(denseFuture.sessionCandleCount, 33);
assert.equal(denseFuture.vwapByCandle.length, 33,
  "the futures quality snapshot must retain session VWAP at each completed 5-minute candle");
assert.equal(denseFuture.vwapByCandle[0].timestamp, new Date(Date.parse("2026-12-16T09:15:00+05:30")).toISOString());
assert.ok(denseFuture.vwapByCandle.every(item => Number.isFinite(item.vwap) && item.vwap > 0));
assert.equal(denseFuture.expectedBars, 33);
assert.ok(denseFuture.positiveBars >= 17);
assert.ok(denseFuture.futureClose > denseFuture.vwap);

const finalRegularSessionNow = Date.parse("2026-12-16T15:45:00+05:30");
const finalRegularSession = globalThis.MultiIndexScanner.evaluateFutureVwap(
  makeFutureBars({ lastIndex: 77 }), finalRegularSessionNow
);
assert.equal(finalRegularSession.status, "READY");
assert.equal(finalRegularSession.expectedBars, 78,
  "a normal index-futures session now has 78 completed 5-minute slots through 15:45");
assert.equal(finalRegularSession.sessionCandleCount, 78);

const finalExpirySession = globalThis.MultiIndexScanner.evaluateFutureVwap(
  makeFutureBars({ lastIndex: 77 }), finalRegularSessionNow,
  { expiry: Date.parse("2026-12-16T00:00:00+05:30") }
);
assert.equal(finalExpirySession.expectedBars, 75,
  "an index-futures contract stops at 15:30 on its expiry date");
assert.equal(finalExpirySession.sessionCandleCount, 75);

const finalBseSession = globalThis.MultiIndexScanner.evaluateFutureVwap(
  makeFutureBars({ lastIndex: 77 }), Date.parse("2026-12-16T15:47:00+05:30"),
  { sessionEndMinute: 945 }
);
assert.equal(finalBseSession.status, "READY");
assert.equal(finalBseSession.expectedBars, 78,
  "BSE index futures use the 15:45 regular close from 7 Dec 2026, giving 78 completed 5-minute slots");
assert.equal(finalBseSession.sessionCandleCount, 78);

const originalRelativeVolumeFixture = relativeVolumeFixture;
relativeVolumeFixture = {
  available: true, volumeOK: false,
  averageVolume: 1500, latestVolume: 1000, historicalSamples: 5
};
const belowAverageFuture = globalThis.MultiIndexScanner.evaluateFutureVwap(
  makeFutureBars({ volumeEvery: 1 }), fixedNow
);
assert.equal(belowAverageFuture.status, "READY",
  "a computable VWAP remains data-ready even when its separate relative-volume gate fails");
assert.equal(belowAverageFuture.relativeVolumeAvailable, true);
assert.equal(belowAverageFuture.volumeOK, false);
assert.equal(relativeVolumeOptions.windowBars, 3,
  "the live multi-index scanner must compare a 15-minute volume window");
assert.match(
  globalThis.MultiIndexScanner.formatFutureQualityStatus({
    ...belowAverageFuture, currentWindowVolume: 1000, volumeWindowMinutes: 15
  }),
  /LAST 15M VOL 1,000 VS AVG 1,500/
);
assert.equal(globalThis.MultiIndexScanner.futureStatusForSide({
  status: "FUTURES VWAP READY", vwap: belowAverageFuture.vwap,
  futureClose: belowAverageFuture.futureClose,
  relativeVolumeAvailable: belowAverageFuture.relativeVolumeAvailable,
  volumeOK: belowAverageFuture.volumeOK
}, "BULLISH"), "BULLISH VWAP CONFIRM • VOLUME BELOW AVERAGE");
relativeVolumeFixture = originalRelativeVolumeFixture;


const feedDiagnosticStatus = globalThis.MultiIndexScanner.formatFutureQualityStatus(
  { status: "FUTURES VOLUME NOT READY", sessionCandleCount: 0, expectedBars: 58,
    positiveBars: 0, minimumPositiveBars: 29, reason: "NO_COMPLETED_CURRENT_SESSION_FUTURES_CANDLE" },
  { tradingSymbol: "BANKEX FUT 31 DEC 26", instrumentKey: "BSE_FO|12345",
    candleDiagnostics: { historicalCount: 64, intradayCount: 0, mergedCount: 64,
      completedTodayCount: 0, latestHistoricalAt: "2026-12-17T15:25:00+05:30",
      latestIntradayAt: null, latestMergedAt: "2026-12-17T15:25:00+05:30" } }
);
assert.match(feedDiagnosticStatus, /API HIST 64 • INTRA 0 • TODAY 0/);
assert.match(feedDiagnosticStatus, /LATEST API 17 Dec, 03:25 pm/i);

const fallbackCandidateStatus = globalThis.MultiIndexScanner.formatFutureQualityStatus(
  { status: "FUTURES VOLUME NOT READY", sessionCandleCount: 26, expectedBars: 26,
    positiveBars: 4, minimumPositiveBars: 13, reason: "INSUFFICIENT_CURRENT_SESSION_VOLUME_BARS" },
  { tradingSymbol: "FINNIFTY FUT 29 DEC 26", candleDiagnostics: {
    candidateAttempts: [
      { symbol: "FINNIFTY FUT 29 DEC 26", positive: 4, minimumPositive: 13, ready: false },
      { symbol: "FINNIFTY FUT 26 JAN 27", positive: 18, minimumPositive: 13, ready: true }
    ]
  } }
);
assert.match(fallbackCandidateStatus, /FUTURES CONTRACT CHECK FINNIFTY FUT 29 DEC 26 4\/13 \/ FINNIFTY FUT 26 JAN 27 18\/13 READY/);

const sparseFuture = globalThis.MultiIndexScanner.evaluateFutureVwap(makeFutureBars({ volumeEvery: 3 }), fixedNow);
assert.equal(sparseFuture.status, "FUTURES VOLUME NOT READY");
assert.equal(sparseFuture.sessionCandleCount, 33);
assert.equal(sparseFuture.positiveBars, 11);
assert.equal(sparseFuture.minimumPositiveBars, 17);

const zeroVolumeFuture = globalThis.MultiIndexScanner.evaluateFutureVwap(
  makeFutureBars().map(row => [...row.slice(0, 5), 0, row[6]]), fixedNow
);
assert.equal(zeroVolumeFuture.status, "FUTURES VOLUME NOT READY");
assert.equal(zeroVolumeFuture.sessionCandleCount, 33);
assert.equal(zeroVolumeFuture.positiveBars, 0);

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
const priorSessionQuality = globalThis.MultiIndexScanner.evaluateFutureVwap(priorSessionOnly, fixedNow);
assert.equal(priorSessionQuality.sessionCandleCount, 0);
assert.equal(priorSessionQuality.positiveBars, 0);
assert.match(
  globalThis.MultiIndexScanner.formatFutureQualityStatus(priorSessionQuality, {
    tradingSymbol: "BANKEX FUT", expiry: Date.parse("2026-12-29T00:00:00+05:30")
  }),
  /SESSION BARS 0\/33.*POSITIVE VOLUME BARS 0 \(MIN 17\).*CONTRACT BANKEX FUT.*EXP 29 Dec 2026/
);

const earlyFuturesNow = Date.parse("2026-12-18T09:43:00+05:30");
const earlyFuturesBars = Array.from({ length: 6 }, (_, index) => {
  const close = 100 + index * 0.1;
  const timestamp = new Date(Date.parse("2026-12-18T09:15:00+05:30") + index * 5 * 60000).toISOString();
  return [timestamp, close - 0.05, close + 0.1, close - 0.1, close, 1000, 0];
});
const earlyFutures = globalThis.MultiIndexScanner.evaluateFutureVwap(earlyFuturesBars, earlyFuturesNow);
assert.equal(earlyFutures.status, "READY", "three completed 5-minute bars plus same-time relative-volume confirmation can validate early");
assert.equal(earlyFutures.positiveBars, 5, "only five 5-minute bars are complete by 09:43");
assert.equal(earlyFutures.minimumPositiveBars, 3, "early VWAP needs at least three completed current-session bars");
assert.match(
  globalThis.MultiIndexScanner.formatFutureQualityStatus(earlyFutures),
  /SESSION BARS 5\/5.*POSITIVE VOLUME BARS 5 \(MIN 3\)/
);



test("scanner table rendering is skipped inside collapsed details and hidden dashboard views", () => {
  const scanner = globalThis.MultiIndexScanner;
  const details = { tagName: "DETAILS", open: false, hidden: false, parentElement: null };
  const dashboardView = { tagName: "SECTION", hidden: false, parentElement: null };
  details.parentElement = dashboardView;
  const tableBody = { tagName: "TBODY", hidden: false, parentElement: details };

  assert.equal(scanner.isScannerDisplayVisible(tableBody), false,
    "a collapsed diagnostics accordion must suppress table redraws");
  details.open = true;
  assert.equal(scanner.isScannerDisplayVisible(tableBody), true,
    "opening diagnostics should allow the latest scanner snapshot to render");
  dashboardView.hidden = true;
  assert.equal(scanner.isScannerDisplayVisible(tableBody), false,
    "switching away from Dashboard must suppress hidden-view rendering");
  assert.equal(scanner.isScannerDisplayVisible(null), false,
    "missing scanner markup must never trigger a render");
});

test("completed option, futures and breadth validations remain visible during secondary candle scanning", () => {
  const scanner = globalThis.MultiIndexScanner;
  const rows = [
    { index: "NIFTY", interval: 5, optionStatus: "CHECKING", futuresStatus: "CHECKING", breadthStatus: "CHECKING" },
    { index: "BANKNIFTY", interval: 5, optionStatus: "CHECKING", futuresStatus: "CHECKING", breadthStatus: "CHECKING" },
    { index: "FINNIFTY", interval: 5, optionStatus: "CHECKING", futuresStatus: "CHECKING", breadthStatus: "CHECKING" }
  ];
  const options = new Map([
    ["NIFTY", { status: "TWO EXPIRIES READY" }],
    ["BANKNIFTY", { status: "TWO EXPIRIES READY" }],
    ["FINNIFTY", { status: "TWO EXPIRIES READY" }]
  ]);
  const futures = new Map([
    ["NIFTY", {
      status: "FUTURES VOLUME NOT READY • SESSION BARS 6/10 • POSITIVE VOLUME BARS 6 (MIN 10)",
      dataResponseReceived: true
    }],
    ["BANKNIFTY", "BEARISH VWAP CONFIRM"],
    ["FINNIFTY", "FUTURES DATA STALE"]
  ]);
  const breadth = new Map([
    ["NIFTY", { valid: true, status: "BEARISH BREADTH CONFIRM" }],
    ["BANKNIFTY", { valid: true, status: "BEARISH BREADTH CONFIRM" }],
    ["FINNIFTY", { valid: false, reason: "WEIGHT_SOURCE_STALE_OR_INVALID" }]
  ]);
  scanner.applyValidationToProgressRows(rows, options, futures, breadth);
  assert.equal(rows[0].optionStatus, "TWO EXPIRIES READY");
  assert.match(rows[0].futuresStatus, /SESSION BARS 6\/10/);
  assert.equal(rows[0].futuresDataReceived, true);
  assert.equal(rows[1].futuresStatus, "BEARISH VWAP CONFIRM");
  assert.equal(rows[1].futuresDataReceived, false);
  assert.equal(rows[2].futuresStatus, "FUTURES DATA STALE");
  assert.equal(rows[2].breadthStatus, "BREADTH NOT READY • WEIGHT_SOURCE_STALE_OR_INVALID");
  assert.ok(rows.every(row => row.signalStatus === "WAIT • SCANNER COMPLETING TIMEFRAME FEEDS"));

  const unweightedBseRow = {
    index: "SENSEX", interval: 5,
    optionStatus: "CHECKING", futuresStatus: "CHECKING", breadthStatus: "CHECKING"
  };
  scanner.applyValidationToProgressRows([unweightedBseRow], new Map(), new Map(), new Map([
    ["SENSEX", {
      valid: true, mode: "UNWEIGHTED_ADVANCE_DECLINE",
      exchange: "BSE", status: "BULLISH ADVANCE/DECLINE BREADTH"
    }]
  ]));
  assert.match(unweightedBseRow.breadthStatus, /UNWEIGHTED/);
  assert.match(unweightedBseRow.breadthStatus, /BSE OFFICIAL WEIGHTS NOT CONFIGURED/);
  assert.match(unweightedBseRow.breadthStatus, /NOT SIGNAL CONFIRMATION/);
});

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
  { index: "NIFTY", interval: 15, status: "BULLISH BIAS", lastCandleAt: new Date(FIXED_NOW - 15 * 60000).toISOString() },
  { index: "NIFTY", interval: 30, status: "BULLISH BIAS", lastCandleAt: new Date(FIXED_NOW - 30 * 60000).toISOString() }
], "NIFTY", "BULLISH", 5, FIXED_NOW);
assert.equal(alignedBull.valid, true);

const alignedScalping = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "NIFTY", interval: 15, status: "BEARISH BIAS", lastCandleAt: new Date(FIXED_NOW - 15 * 60000).toISOString() },
  { index: "NIFTY", interval: 30, status: "BEARISH BIAS", lastCandleAt: new Date(FIXED_NOW - 30 * 60000).toISOString() }
], "NIFTY", "BEARISH", 1, FIXED_NOW);
assert.equal(alignedScalping.valid, true);

const alignedTenMinute = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "NIFTY", interval: 15, status: "BEARISH BIAS", lastCandleAt: new Date(FIXED_NOW - 15 * 60000).toISOString() },
  { index: "NIFTY", interval: 30, status: "BEARISH BIAS", lastCandleAt: new Date(FIXED_NOW - 30 * 60000).toISOString() }
], "NIFTY", "BEARISH", 10, FIXED_NOW);
assert.equal(alignedTenMinute.valid, true,
  "10m setups must use 15m/30m alignment and must not wait for a 60m candle");

const neutralShortTimeframe = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "NIFTY", interval: 15, status: "SIDEWAYS / MIXED", lastCandleAt: new Date(FIXED_NOW - 15 * 60000).toISOString() },
  { index: "NIFTY", interval: 30, status: "SIDEWAYS / MIXED", lastCandleAt: new Date(FIXED_NOW - 30 * 60000).toISOString() }
], "NIFTY", "BULLISH", 5, FIXED_NOW);
assert.equal(neutralShortTimeframe.valid, true,
  "fresh neutral 15m/30m context must not veto a fully validated 1m–10m candidate");

const oneAlignedOneNeutral = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "NIFTY", interval: 15, status: "BULLISH BIAS", lastCandleAt: new Date(FIXED_NOW - 15 * 60000).toISOString() },
  { index: "NIFTY", interval: 30, status: "SIDEWAYS / MIXED", lastCandleAt: new Date(FIXED_NOW - 30 * 60000).toISOString() }
], "NIFTY", "BULLISH", 3, FIXED_NOW);
assert.equal(oneAlignedOneNeutral.valid, true,
  "one aligned and one fresh neutral higher timeframe must allow short-timeframe validation");

const neutralStillRequiresFreshData = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "NIFTY", interval: 15, status: "SIDEWAYS / MIXED", lastCandleAt: new Date(FIXED_NOW - 46 * 60000).toISOString() },
  { index: "NIFTY", interval: 30, status: "SIDEWAYS / MIXED", lastCandleAt: new Date(FIXED_NOW - 30 * 60000).toISOString() }
], "NIFTY", "BULLISH", 5, FIXED_NOW);
assert.equal(neutralStillRequiresFreshData.valid, false);
assert.equal(neutralStillRequiresFreshData.reason, "15M_CANDLE_STALE_OR_UNVERIFIED");

const opposingShortTimeframe = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "NIFTY", interval: 15, status: "SIDEWAYS / MIXED", lastCandleAt: new Date(FIXED_NOW - 15 * 60000).toISOString() },
  { index: "NIFTY", interval: 30, status: "BEARISH BIAS", lastCandleAt: new Date(FIXED_NOW - 30 * 60000).toISOString() }
], "NIFTY", "BULLISH", 5, FIXED_NOW);
assert.equal(opposingShortTimeframe.valid, false);
assert.equal(opposingShortTimeframe.reason, "30M_DIRECTION_NOT_ALIGNED");

const neutralSwingStillBlocks = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "BANKNIFTY", interval: 30, status: "SIDEWAYS / MIXED", lastCandleAt: new Date(FIXED_NOW - 30 * 60000).toISOString() },
  { index: "BANKNIFTY", interval: 60, status: "BULLISH BIAS", lastCandleAt: new Date(FIXED_NOW - 60 * 60000).toISOString() }
], "BANKNIFTY", "BULLISH", 15, FIXED_NOW);
assert.equal(neutralSwingStillBlocks.valid, false,
  "15m and higher strategies retain strict directional higher-timeframe alignment");

const alignedSwing = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "BANKNIFTY", interval: 30, status: "BULLISH BIAS", lastCandleAt: new Date(FIXED_NOW - 30 * 60000).toISOString() },
  { index: "BANKNIFTY", interval: 60, status: "BULLISH BIAS", lastCandleAt: new Date(FIXED_NOW - 60 * 60000).toISOString() }
], "BANKNIFTY", "BULLISH", 15, FIXED_NOW);
assert.equal(alignedSwing.valid, true);

const alignedHourly = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "SENSEX", interval: 120, status: "BEARISH BIAS", lastCandleAt: new Date(FIXED_NOW - 120 * 60000).toISOString() },
  { index: "SENSEX", interval: 240, status: "BEARISH BIAS", lastCandleAt: new Date(FIXED_NOW - 240 * 60000).toISOString() }
], "SENSEX", "BEARISH", 60, FIXED_NOW);
assert.equal(alignedHourly.valid, true);

const alignedTwoHour = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "FINNIFTY", interval: 240, status: "BULLISH BIAS", lastCandleAt: new Date(FIXED_NOW - 240 * 60000).toISOString() }
], "FINNIFTY", "BULLISH", 120, FIXED_NOW);
assert.equal(alignedTwoHour.valid, true);

const unsupportedFourHour = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "NIFTY", interval: 120, status: "BULLISH BIAS" }
], "NIFTY", "BULLISH", 240);
assert.equal(unsupportedFourHour.valid, false);
assert.equal(unsupportedFourHour.reason, "HIGHER_TIMEFRAME_CONFIRMATION_UNAVAILABLE");

const conflictingHigherTimeframe = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "NIFTY", interval: 15, status: "BULLISH BIAS", lastCandleAt: new Date(FIXED_NOW - 15 * 60000).toISOString() },
  { index: "NIFTY", interval: 30, status: "BEARISH BIAS", lastCandleAt: new Date(FIXED_NOW - 30 * 60000).toISOString() }
], "NIFTY", "BULLISH", 5, FIXED_NOW);
assert.equal(conflictingHigherTimeframe.valid, false);
assert.equal(conflictingHigherTimeframe.reason, "30M_DIRECTION_NOT_ALIGNED");

const missingHigherTimeframe = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "NIFTY", interval: 15, status: "BULLISH BIAS", lastCandleAt: new Date(FIXED_NOW - 15 * 60000).toISOString() }
], "NIFTY", "BULLISH", 5, FIXED_NOW);
assert.equal(missingHigherTimeframe.valid, false);
assert.equal(missingHigherTimeframe.reason, "30M_DATA_NOT_READY");

const staleHigherTimeframe = globalThis.MultiIndexScanner.evaluateMultiTimeframeAlignment([
  { index: "NIFTY", interval: 15, status: "BULLISH BIAS", lastCandleAt: new Date(FIXED_NOW - 46 * 60000).toISOString() },
  { index: "NIFTY", interval: 30, status: "BULLISH BIAS", lastCandleAt: new Date(FIXED_NOW - 30 * 60000).toISOString() }
], "NIFTY", "BULLISH", 5, FIXED_NOW);
assert.equal(staleHigherTimeframe.valid, false);
assert.equal(staleHigherTimeframe.reason, "15M_CANDLE_STALE_OR_UNVERIFIED");

const staleCandidate = {
  index: "NIFTY", interval: 5, status: "BULLISH BIAS",
  lastCandleAt: new Date(FIXED_NOW - 16 * 60000).toISOString()
};
assert.equal(globalThis.MultiIndexScanner.applyCandidateAnalysis(
  staleCandidate, [staleCandidate], new Map(), new Map(), new Map(), FIXED_NOW
), false);
assert.equal(staleCandidate.signalStatus, "WAIT • SIGNAL CANDLE STALE OR UNVERIFIED");

const freshCandidate = {
  index: "NIFTY", interval: 15, status: "BULLISH BIAS",
  lastCandleAt: new Date(FIXED_NOW - 15 * 60000).toISOString()
};
const staleFiveMinuteSpot = {
  index: "NIFTY", interval: 5, status: "BULLISH BIAS", close: 25400,
  lastCandleAt: new Date(FIXED_NOW - 16 * 60000).toISOString()
};
const freshHigherFrames = [
  { index: "NIFTY", interval: 30, status: "BULLISH BIAS", lastCandleAt: new Date(FIXED_NOW - 30 * 60000).toISOString() },
  { index: "NIFTY", interval: 60, status: "BULLISH BIAS", lastCandleAt: new Date(FIXED_NOW - 60 * 60000).toISOString() }
];
assert.equal(globalThis.MultiIndexScanner.applyCandidateAnalysis(
  freshCandidate, [freshCandidate, staleFiveMinuteSpot, ...freshHigherFrames],
  new Map(), new Map(), new Map(), FIXED_NOW
), false);
assert.equal(freshCandidate.signalStatus, "WAIT • FRESH 5M SPOT CANDLE REQUIRED");

const feedFailure = globalThis.MultiIndexScanner.formatCandleFailure({
  error: "INDEX_CANDLE_UPSTREAM_FAILED",
  historicalStatus: 400,
  intradayStatus: 200,
  historicalError: "Invalid interval",
  intradayError: "Request rejected"
}, { status: 502 });
assert.match(feedFailure, /HTTP 502/);
assert.match(feedFailure, /HIST 400/);
assert.match(feedFailure, /INTRADAY 200/);
assert.match(feedFailure, /Invalid interval/);
assert.match(feedFailure, /Request rejected/);

const unavailableRows = globalThis.MultiIndexScanner.makeUnavailableRows("TEST_SCAN_FAILED");
assert.equal(unavailableRows.length, 60);
assert.ok(unavailableRows.every(row => row.status === "DATA NOT READY"));
assert.ok(unavailableRows.every(row => row.signalStatus === "WAIT • TEST_SCAN_FAILED"));
assert.equal(globalThis.MultiIndexScanner.countGatedSetups(unavailableRows), 0);

const gatedSummary = globalThis.MultiIndexScanner.countGatedSetups([
  { index: "NIFTY", interval: 5, signalStatus: "GATED • CE SETUP" },
  { index: "BANKNIFTY", interval: 5, signalStatus: "GATED • PE SETUP" },
  { index: "FINNIFTY", interval: 5, signalStatus: "WAIT • OFFICIAL BREADTH MISSING" },
  { index: "SENSEX", interval: 10, signalStatus: "GATED • CE SETUP" },
  { index: "BANKEX", interval: 5, signalStatus: "PRELIMINARY • BUY PE" }
]);
assert.equal(gatedSummary, 3, "Summary counts gated CE/PE setups across supported timeframes");

test("technical bias diagnostics expose each independent EMA, RSI, MACD and ADX gate", () => {
  const source = require("node:fs").readFileSync(require.resolve("../multi-market-scanner.js"), "utf8");
  for (const field of [
    "closeAboveEma20", "ema20AboveEma50", "rsiBullish",
    "macdBullish", "adxTrend", "biasDiagnostics"
  ]) assert.ok(source.includes(field), "missing technical diagnostic: " + field);
  assert.match(source, /BIAS CHECK/);
});

console.log("Multi-index scanner freshness and futures VWAP quality tests passed.");

function sessionBarsForScanner(day, count, base, step = 0) {
  const start = Date.parse(day + "T03:45:00.000Z"); // 09:15 IST
  return Array.from({ length: count }, (_, i) => {
    const open = base + i * step;
    return {
      timestamp: new Date(start + i * 5 * 60000).toISOString(),
      open, high: open + 1, low: open - 1, close: open + 0.2
    };
  });
}

test("scanner locks bullish signals below previous-day low until PDH/PDL levels and reclaim retest are ready", () => {
  const previousSession = sessionBarsForScanner("2026-12-15", 75, 100);
  const currentSession = sessionBarsForScanner("2026-12-16", 9, 95);
  const candles = [...previousSession, ...currentSession];
  const lastCandleAt = new Date(FIXED_NOW - 5 * 60000).toISOString();
  const candidate = {
    index: "NIFTY", interval: 5, status: "BULLISH BIAS",
    close: 95.2, lastCandleAt, candles
  };
  const higher15 = {
    index: "NIFTY", interval: 15, status: "BULLISH BIAS",
    lastCandleAt: new Date(FIXED_NOW - 15 * 60000).toISOString()
  };
  const higher30 = {
    index: "NIFTY", interval: 30, status: "BULLISH BIAS",
    lastCandleAt: new Date(FIXED_NOW - 30 * 60000).toISOString()
  };
  const allowed = globalThis.MultiIndexScanner.applyCandidateAnalysis(
    candidate, [candidate, higher15, higher30], new Map(), new Map(), new Map(), FIXED_NOW
  );
  assert.equal(allowed, false);
  assert.equal(candidate.previousSessionLevels.date, "2026-12-15");
  assert.equal(candidate.previousSessionLevels.low, 99);
  assert.equal(candidate.signalStatus, "WAIT • PDL_RECLAIM_RETEST_REQUIRED");
  assert.equal(candidate.optionAnalysis.reason, "PDL_RECLAIM_RETEST_REQUIRED");
});

test("scanner fails closed when a complete previous cash session cannot be verified", () => {
  const candles = sessionBarsForScanner("2026-12-16", 9, 95);
  const lastCandleAt = new Date(FIXED_NOW - 5 * 60000).toISOString();
  const candidate = {
    index: "NIFTY", interval: 5, status: "BULLISH BIAS",
    close: 95.2, lastCandleAt, candles
  };
  const higher15 = {
    index: "NIFTY", interval: 15, status: "BULLISH BIAS",
    lastCandleAt: new Date(FIXED_NOW - 15 * 60000).toISOString()
  };
  const higher30 = {
    index: "NIFTY", interval: 30, status: "BULLISH BIAS",
    lastCandleAt: new Date(FIXED_NOW - 30 * 60000).toISOString()
  };
  assert.equal(globalThis.MultiIndexScanner.applyCandidateAnalysis(
    candidate, [candidate, higher15, higher30], new Map(), new Map(), new Map(), FIXED_NOW
  ), false);
  assert.equal(candidate.signalStatus, "WAIT • PREVIOUS SESSION PDH/PDL NOT READY");
});



test("scanner recognizes direct and nested Upstox 429 rate-limit responses", () => {
  const scanner = globalThis.MultiIndexScanner;
  assert.equal(scanner.isUpstoxRateLimited({}, { status: 429 }), true);
  assert.equal(scanner.isUpstoxRateLimited({
    historicalStatus: 429, intradayStatus: 200
  }, { status: 502 }), true);
  assert.equal(scanner.isUpstoxRateLimited({
    error: "UPSTOX_RATE_LIMITED"
  }, { status: 502 }), true);
  assert.equal(scanner.isUpstoxRateLimited({
    historicalStatus: 400, intradayStatus: 200
  }, { status: 502 }), false);
});

test("historical scanner mode is exported, refreshes on a separate cadence, and never calls option APIs", () => {
  const scanner = globalThis.MultiIndexScanner;
  assert.equal(typeof scanner.startHistorical, "function");
  assert.equal(typeof scanner.refreshHistorical, "function");
  assert.match(scanner.startHistorical.toString(), /15 \* 60 \* 1000/);
  assert.match(scanner.refreshHistorical.toString(), /HISTORICAL ONLY • NO SIGNAL/);
  assert.match(scanner.refreshHistorical.toString(), /NOT QUERIED • HISTORICAL MODE/);
  assert.doesNotMatch(scanner.refreshHistorical.toString(), /fetchOptionStatus|fetchFutureConfirmation|fetchBreadth/);
});


test("live scanner schedules the next full scan after the current scan completes", () => {
  const refreshStart = scannerSource.indexOf("async function refresh()");
  const refreshEnd = scannerSource.indexOf("async function refreshHistorical()", refreshStart);
  assert.ok(refreshStart >= 0 && refreshEnd > refreshStart);
  const refreshBody = scannerSource.slice(refreshStart, refreshEnd);
  assert.match(refreshBody, /if \(running\) return;/);
  assert.match(refreshBody, /scheduleLiveRefresh\(activeGeneration/);
  assert.match(refreshBody, /rateLimitCooldownUntil - Date\.now\(\)/);
  const schedulerStart = scannerSource.indexOf("function scheduleLiveRefresh(");
  assert.ok(schedulerStart >= 0);
  const startStart = scannerSource.indexOf("function start()");
  const startEnd = scannerSource.indexOf("function startHistorical()", startStart);
  assert.ok(startStart >= 0 && startEnd > startStart);
  const startBody = scannerSource.slice(startStart, startEnd);
  assert.match(startBody, /startBrowserScanHeartbeat\(\)/);
  assert.doesNotMatch(startBody, /\n\s+refresh\(\);/,
    "live REST scanning must wait until the browser lease heartbeat grants ownership");
  assert.doesNotMatch(startBody, /setInterval\(refresh, REFRESH_MS\)/);
  assert.match(startBody, /clearTimeout\(timer\)/);
  assert.match(startBody, /if \(scannerMode === "live" && \(running \|\| timer\)\) \{\s*startBrowserScanHeartbeat\(\);\s*return;\s*\}/,
    "visibility/focus recovery must renew the browser lease without invalidating an in-progress live scan");
  assert.match(scannerSource, /persistLastCompleteLiveSnapshot\(results, lastScanAt\)/);
  assert.match(scannerSource, /restoreLastCompleteLiveSnapshot\(\)/);
  assert.match(scannerSource, /restoredSnapshotPending \|\| String\(stage\)\.includes\("LAST COMPLETE SNAPSHOT"\)/);
});

test("a live scan invalidated by a mode-generation transition is rescheduled", () => {
  const refreshStart = scannerSource.indexOf("async function refresh()");
  const refreshEnd = scannerSource.indexOf("async function refreshHistorical()", refreshStart);
  const refreshBody = scannerSource.slice(refreshStart, refreshEnd);
  assert.match(refreshBody, /if \(scannerMode === "live" && browserScanOwner && !timer\)/,
    "a live scanner must schedule again after an in-flight generation is invalidated only while it owns the scanner lease");
  assert.match(refreshBody, /const activeGeneration = modeGeneration/);
  assert.match(refreshBody, /scheduleLiveRefresh\(activeGeneration/);
});

test("cash-session filter includes the final complete candle and rejects after-close candles", () => {
  const scanner = globalThis.MultiIndexScanner;
  assert.equal(scanner.isRegularCashSessionCandle("2026-12-16T15:29:00+05:30", 1), true);
  assert.equal(scanner.isRegularCashSessionCandle("2026-12-16T15:25:00+05:30", 5), true);
  assert.equal(scanner.isRegularCashSessionCandle("2026-12-16T15:30:00+05:30", 1), false);
  assert.equal(scanner.isRegularCashSessionCandle("2026-12-16T15:30:00+05:30", 15), false);
  assert.equal(scanner.isRegularCashSessionCandle("2026-12-16T09:14:00+05:30", 1), false);
  assert.equal(scanner.isRegularCashSessionCandle("2026-12-19T11:00:00+05:30", 5), false);
});

test("historical bias excludes completed index candles outside regular cash hours", () => {
  const valid = Array.from({ length: 60 }, (_, index) => {
    const close = 100 + index * 0.02;
    const time = Date.parse("2026-12-16T09:15:00+05:30") + index * 5 * 60000;
    return [new Date(time).toISOString(), close - 0.01, close + 0.05, close - 0.05, close, 1000, 0];
  });
  valid.push(["2026-12-16T15:35:00+05:30", 105, 106, 104, 105, 1000, 0]);
  valid.push(["2026-12-16T15:39:00+05:30", 105, 106, 104, 105, 1000, 0]);
  const result = globalThis.MultiIndexScanner.analyzeCandles(valid, 5, {
    historical: true, now: Date.parse("2026-12-16T16:00:00+05:30")
  });
  assert.equal(result.bias, "BULLISH BIAS");
  assert.equal(result.count, 60);
  assert.equal(result.excludedSessionCandles, 2);
  assert.equal(Date.parse(result.lastCandleAt), Date.parse("2026-12-16T14:10:00+05:30"));
});


test("scanner keeps computable futures VWAP separate from the mandatory relative-volume gate", () => {
  relativeVolumeFixture = {
    available: false, volumeOK: false,
    reason: "INSUFFICIENT_SAME_TIME_VOLUME_HISTORY",
    historicalSamples: 2, requiredSamples: 3
  };
  const noBaseline = globalThis.MultiIndexScanner.evaluateFutureVwap(makeFutureBars(), fixedNow);
  assert.equal(noBaseline.status, "READY");
  assert.equal(noBaseline.relativeVolumeAvailable, false);
  assert.equal(noBaseline.volumeOK, false);
  assert.equal(noBaseline.relativeVolumeReason, "INSUFFICIENT_SAME_TIME_VOLUME_HISTORY");
  assert.equal(globalThis.MultiIndexScanner.futureStatusForSide({
    status: "FUTURES VWAP READY", vwap: noBaseline.vwap,
    futureClose: noBaseline.futureClose,
    relativeVolumeAvailable: noBaseline.relativeVolumeAvailable,
    relativeVolumeReason: noBaseline.relativeVolumeReason,
    volumeOK: noBaseline.volumeOK
  }, "BULLISH"),
  "FUTURES RELATIVE VOLUME NOT READY • INSUFFICIENT_SAME_TIME_VOLUME_HISTORY");

  relativeVolumeFixture = {
    available: true, volumeOK: false,
    averageVolume: 1200, latestVolume: 1000,
    comparisonVolume: 2500, historicalSamples: 3, windowMinutes: 15
  };
  const belowAverage = globalThis.MultiIndexScanner.evaluateFutureVwap(makeFutureBars(), fixedNow);
  assert.equal(belowAverage.status, "READY");
  assert.equal(belowAverage.relativeVolumeAvailable, true);
  assert.equal(belowAverage.volumeOK, false);
  assert.equal(globalThis.MultiIndexScanner.futureStatusForSide({
    status: "FUTURES VWAP READY", vwap: belowAverage.vwap,
    futureClose: belowAverage.futureClose,
    relativeVolumeAvailable: belowAverage.relativeVolumeAvailable,
    volumeOK: belowAverage.volumeOK
  }, "BULLISH"), "BULLISH VWAP CONFIRM • VOLUME BELOW AVERAGE");

  relativeVolumeFixture = {
    available: true, volumeOK: true,
    averageVolume: 900, latestVolume: 1000,
    comparisonVolume: 3000, historicalSamples: 3, windowMinutes: 15
  };
  const aboveAverage = globalThis.MultiIndexScanner.evaluateFutureVwap(makeFutureBars(), fixedNow);
  assert.equal(aboveAverage.status, "READY");
  assert.equal(aboveAverage.volumeOK, true);
  assert.equal(aboveAverage.relativeVolumeAvailable, true);
  assert.equal(aboveAverage.volumeSamples, 3);
  assert.equal(globalThis.MultiIndexScanner.futureStatusForSide({
    status: "FUTURES VWAP READY", vwap: aboveAverage.vwap,
    futureClose: aboveAverage.futureClose,
    relativeVolumeAvailable: aboveAverage.relativeVolumeAvailable,
    volumeOK: aboveAverage.volumeOK
  }, "BULLISH"), "BULLISH VWAP CONFIRM");
});



test("selected-index Futures panel title follows the selected chart index and identity is checked", () => {
  const fs = require("node:fs");
  const html = fs.readFileSync("index.html", "utf8");
  const app = fs.readFileSync("script.js", "utf8");
  assert.match(html, /id="futureFeedHeading"/);
  assert.match(html, /selected index[’']s nearest Futures 5-minute candles/i);
  assert.match(app, /setIndicatorText\("futureFeedHeading", String\(indexName \|\| "SELECTED INDEX"\)\.toUpperCase\(\) \+ " FUTURES • VOLUME \/ VWAP SOURCE"\)/);
  const start = app.indexOf("async function refreshSelectedIndexFutureCandles()");
  const end = app.indexOf("async function refreshHeavyweights()", start);
  const body = app.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(body, /encodeURIComponent\(selectedIndex\)/);
  assert.match(body, /payload\?\.index !== selectedIndex/);
});


test("scanner preserves the actual candle-analysis failure reason", () => {
  const start = scannerSource.indexOf("async function fetchOne(index, interval, options = {})");
  const end = scannerSource.indexOf("function evaluateFutureVwap", start);
  assert.ok(start >= 0 && end > start);
  const body = scannerSource.slice(start, end);
  assert.match(body, /reason: result\.reason \|\| null/);
  assert.ok(!body.includes("receivedAt: payload.receivedAt, reason: null"));
});

test("scanner uses the same official index-option-chain endpoint for NIFTY and all other indices", () => {
  const start = scannerSource.indexOf("async function fetchOptionExpiry(index, expiry, expectedSpot)");
  const end = scannerSource.indexOf("async function fetchOptionStatus(index, expectedSpot)", start);
  assert.ok(start >= 0 && end > start);
  const body = scannerSource.slice(start, end);
  assert.ok(body.includes('"/api/index-option-chain?"'));
  assert.ok(body.includes("new URLSearchParams({ index, expiry })"));
  assert.ok(body.includes("payload.index === index"));
  assert.ok(!body.includes('"/api/option-chain?"'));
});


test("scanner fetches NIFTY and all other index futures through the same official resolver", () => {
  const start = scannerSource.indexOf("async function fetchFutureConfirmation(index, expectedSpot)");
  const end = scannerSource.indexOf("function futureStatusForSide", start);
  assert.ok(start >= 0 && end > start);
  const body = scannerSource.slice(start, end);
  assert.ok(body.includes('"/api/index-futures-candles?"'));
  assert.ok(body.includes("new URLSearchParams({ index, interval: \"5\" })"));
  assert.ok(body.includes("payload.index === index"));
  assert.ok(!body.includes('"/api/nifty-future-candles?'));
  assert.ok(body.includes("evaluateFutureVwap(payload.data.data.candles"));
});


test("live scanner fetches the six primary 5-minute index feeds as one bounded batch", () => {
  const refreshStart = scannerSource.indexOf("async function refresh()");
  const refreshEnd = scannerSource.indexOf("async function refreshHistorical()", refreshStart);
  const refreshBody = scannerSource.slice(refreshStart, refreshEnd);
  assert.match(refreshBody, /fetchPrimaryResults\(tasks\.slice\(0, INDEXES\.length\)\)/);
  assert.match(refreshBody, /PRIMARY 5-MINUTE INDEX BATCH/);
  assert.match(refreshBody, /tasks\.slice\(INDEXES\.length\), CONCURRENCY/);
  assert.ok(refreshBody.indexOf("let optionsCompleted = 0;") <
    refreshBody.indexOf("const secondaryResults = await runPool"),
    "option/futures/breadth validation must begin before the 54 secondary candle feeds");
  assert.match(refreshBody, /PRIMARY 5-MINUTE FEEDS READY • STARTING VALIDATION/);

  assert.doesNotMatch(refreshBody, /runPool\(tasks, 1,/);
});



test("live scanner evaluates short-timeframe signals before requesting the remaining 10m-to-240m feeds", () => {
  const refreshStart = scannerSource.indexOf("async function refresh()");
  const refreshEnd = scannerSource.indexOf("async function refreshHistorical()", refreshStart);
  const refreshBody = scannerSource.slice(refreshStart, refreshEnd);
  assert.ok(refreshBody.includes("const scanOrder = [5, 1, 2, 3, 15, 30, 10, 60, 120, 240]"));
  const progressEval = refreshBody.indexOf("applyCandidateAnalysis(candidate, progressRows, optionMap, futuresMap, breadthMap)");
  const allFeedsDone = refreshBody.indexOf("const orderedResults = [...primaryResults, ...secondaryResults]");
  assert.ok(progressEval > 0 && allFeedsDone > progressEval,
    "candidate evaluation must happen in the secondary-feed progress callback, before all 60 feeds finish");
  assert.match(refreshBody, /EARLY TIMEFRAME SIGNALS AVAILABLE/);
  assert.match(scannerSource, /item\.signalStatus = analysis\.optionType === "CE" \? "BUY CE" : "BUY PE"/);
});

test("historical scanner also batches all six primary 5-minute index feeds", () => {
  const refreshStart = scannerSource.indexOf("async function refreshHistorical()");
  const refreshEnd = scannerSource.indexOf("function start()", refreshStart);
  const refreshBody = scannerSource.slice(refreshStart, refreshEnd);
  assert.match(refreshBody, /fetchPrimaryResults\(tasks\.slice\(0, INDEXES\.length\)\)/);
  assert.match(refreshBody, /HISTORICAL PRIMARY 5-MIN BATCH/);
  assert.match(refreshBody, /tasks\.slice\(INDEXES\.length\), CONCURRENCY/);
  assert.doesNotMatch(refreshBody, /runPool\(tasks, 1,/);
});


test("live startup avoids a duplicate chart-candle request after market status confirms open", () => {
  const appSource = fs.readFileSync("script.js", "utf8");
  assert.match(appSource, /if \(!wasOpen && !liveRefreshInFlight && \(!candles\.length \|\| !liveConnected\)\)\s*\{\s*refreshLiveCandles\(\);\s*\}/);
  const startup = appSource.slice(appSource.indexOf("function switchToLive()"), appSource.indexOf("/* TIMEFRAME */"));
  assert.match(startup, /refreshLiveCandles\(\);/);
  assert.match(startup, /refreshUpstoxMarketStatus\(\);/);
});

test("live dashboard automatically recovers its feed after returning from a background tab", () => {
  const source = fs.readFileSync("script.js", "utf8");
  assert.match(source, /document\.addEventListener\("visibilitychange", \(\) => \{/);
  assert.match(source, /if \(document\.visibilityState === "visible"\) \{\s*resumeLiveFeedsAfterTabReturn\("visibilitychange"\)/);
  assert.match(source, /window\.addEventListener\("focus", \(\) => \{\s*resumeLiveFeedsAfterTabReturn\("window-focus"\)/);
  assert.match(source, /window\.addEventListener\("pageshow"/);
  const start = source.indexOf("async function resumeLiveFeedsAfterTabReturn(");
  const end = source.indexOf("/* CANDLE COUNTDOWN", start);
  const recovery = source.slice(start, end);
  assert.match(recovery, /await refreshUpstoxMarketStatus\(\)/);
  assert.ok(recovery.includes("const activityAt = lastAnyIndexTickAt || lastWsConnectionAt"));
  assert.doesNotMatch(recovery, /activityAt\s*=\s*Math\.max\([^)]*lastWsMessageAt/);
  assert.match(recovery, /now - activityAt > 20000/);
  assert.match(recovery, /liveWs = null/);
  assert.match(recovery, /socket\.close\(4000, "BACKGROUND_TAB_RESUME"\)/);
  assert.match(recovery, /await Promise\.all\(\[[\s\S]*?refreshAllIndexLiveQuotes\(\)[\s\S]*?refreshLiveCandles\(\)/);
});


test("scanner requests and displays raw BANKEX 5-minute session diagnostics without changing other index feeds", () => {
  assert.match(scannerSource, /if \(index === "BANKEX"\) query\.set\("diagnostics", "1"\)/);
  assert.match(scannerSource, /function formatRawSessionDiagnostics\(diagnostics, contract = \{\}\)/);
  for (const source of ["historicalSession", "intradaySession", "mergedSession", "missingTimestamps", "zeroVolumeTimestamps"]) {
    assert.ok(scannerSource.includes(source), "scanner diagnostics should consume " + source);
  }
  assert.match(scannerSource, /BANKEX RAW 5M/);
  assert.match(scannerSource, /quote\.status === "STALE"/);
  assert.match(scannerSource, /" • VOL "/);
  assert.match(scannerSource, /CANDLE Σ/);
  assert.match(scannerSource, /LAST TRADE/);
  assert.match(scannerSource, /const formatDateTime = value =>/);
  assert.match(scannerSource, /formatRawSessionDiagnostics\(payload\.sessionDiagnostics, payload\)/);
  assert.match(scannerSource, /TODAY POSITIVE\/ZERO VOL/);
  assert.match(scannerSource, /formatDateTime\(quote\.lastTradeAt\)/,
    "BANKEX quote diagnostics must show date as well as time to expose stale timestamps");
  assert.match(scannerSource, /HIST API TODAY/);
  assert.match(scannerSource, /API RAW H\/I\/M/);
  assert.match(scannerSource, /LAST RAW/);
  assert.match(scannerSource, /api\.latestHistoricalAt/);
  assert.match(scannerSource, /api\.latestIntradayAt/);
  assert.match(scannerSource, /api\.latestMergedAt/);
  assert.match(scannerSource, /bankexDiagnostic \? " • " \+ bankexDiagnostic/);
  assert.match(scannerSource, /item\.futuresDiagnostics = typeof futuresData\.diagnosticsText === "string"/,
    "raw diagnostics must be copied to the final 60-row scan result before rendering");
});


test("scanner progress rendering is coalesced while final snapshots remain immediate", () => {
  assert.match(scannerSource, /let lastDomRenderAt = 0/);
  assert.match(scannerSource, /let renderTimer = null/);
  assert.match(scannerSource, /now - lastDomRenderAt < 750/);
  assert.match(scannerSource, /const urgent = stage === "LAST SCAN"/);
  assert.match(scannerSource, /render\(lastRenderedResults, lastRenderedAt, lastRenderedStage, true\)/);
  assert.match(scannerSource, /clearTimeout\(renderTimer\)/);
});


test("live candle freshness uses a timeframe-scaled limit rather than a flat ten-minute floor", () => {
  const scanner = globalThis.MultiIndexScanner;
  for (const [interval, limitMinutes] of [[1, 2], [2, 4], [3, 6], [5, 10]]) {
    const closeAgeLimitMs = limitMinutes * 60000;
    const candleStartAgeMs = closeAgeLimitMs + interval * 60000;
    const within = { interval, lastCandleAt: new Date(FIXED_NOW - candleStartAgeMs).toISOString() };
    const outside = { interval, lastCandleAt: new Date(FIXED_NOW - (candleStartAgeMs + 1)).toISOString() };
    assert.equal(scanner.isFreshCandleRow(within, FIXED_NOW), true, interval + "m close-age boundary should remain fresh");
    assert.equal(scanner.isFreshCandleRow(outside, FIXED_NOW), false, interval + "m candle stale after its close-age limit must be rejected");
  }
  assert.equal(scanner.analyzeCandles(makeCandles(4), 1, { now: FIXED_NOW }).bias, "STALE DATA",
    "the indicator path must apply the same short-timeframe freshness window after candle close");
});

test("a recent option validation cannot keep a stale source candle as a BUY candidate", () => {
  const row = {
    interval: 1,
    lastCandleAt: new Date(FIXED_NOW - 4 * 60000).toISOString(),
    signalStatus: "BUY CE",
    optionAnalysis: {
      action: "PRELIMINARY_CANDIDATE",
      validatedAt: new Date(FIXED_NOW).toISOString()
    }
  };
  assert.equal(globalThis.MultiIndexScanner.isFreshSignalCandidate(row, FIXED_NOW), false);
});

test("breadth display and readiness counts separate weighted NSE feeds from unweighted BSE monitoring", () => {
  const scanner = globalThis.MultiIndexScanner;
  const unweighted = scanner.formatBreadthStatus({
    valid: true, mode: "UNWEIGHTED_ADVANCE_DECLINE", exchange: "BSE",
    status: "BEARISH ADVANCE/DECLINE BREADTH"
  });
  assert.match(unweighted, /^UNWEIGHTED/);
  assert.match(unweighted, /BSE OFFICIAL WEIGHTS NOT CONFIGURED/);
  assert.match(unweighted, /NOT SIGNAL CONFIRMATION/);

  const rows = [
    ...["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"].map(index => ({
      index, interval: 5, breadthValid: true, breadthMode: "WEIGHTED_CONSTITUENT",
      breadthSignalGrade: true, breadthStatus: "MIXED / NO BREADTH CONFIRMATION"
    })),
    ...["SENSEX", "BANKEX"].map(index => ({
      index, interval: 5, breadthValid: true, breadthMode: "UNWEIGHTED_ADVANCE_DECLINE",
      breadthSignalGrade: false, breadthStatus: unweighted
    }))
  ];
  assert.deepEqual(scanner.summarizeBreadthReadiness(rows), {
    checked: 6, weightedReady: 4, unweightedMonitoring: 2, unavailable: 0
  });
  rows[2].breadthValid = false;
  rows[2].breadthSignalGrade = false;
  rows[2].breadthStatus = "BREADTH NOT READY • QUOTE_SNAPSHOT_STALE";
  assert.deepEqual(scanner.summarizeBreadthReadiness(rows), {
    checked: 6, weightedReady: 3, unweightedMonitoring: 2, unavailable: 1
  });
});

test("index futures resolver tries nearby contracts when current-session candles are missing", () => {
  assert.ok(workerSource.includes('const candidateLimit = Math.min(indexId === "BANKEX" ? 4 : 3, futureCandidates.length)'));
  assert.ok(workerSource.includes("positiveVolumeTodayCount >= minimumPositiveBars"));
  assert.ok(workerSource.includes("latestIsFresh"));
  assert.ok(workerSource.includes("if (readyForCurrentSession)"));
  assert.ok(workerSource.includes("candidateAttempts.length > 1"));
  assert.ok(scannerSource.includes("CONTRACT CHECK"));
});

test("BANKEX is explicitly signal-locked when diagnostics confirm zero completed current-session futures candles", () => {
  const scanner = globalThis.MultiIndexScanner;
  assert.equal(scanner.hasExplicitlyMissingCurrentSessionFutures({
    candleDiagnostics: { completedTodayCount: 0 }
  }), true);
  assert.equal(scanner.hasExplicitlyMissingCurrentSessionFutures({
    candleDiagnostics: { completedTodayCount: 1 }
  }), false);
  assert.equal(scanner.hasExplicitlyMissingCurrentSessionFutures({}), false);
  assert.match(scannerSource, /BANKEX NO CURRENT-SESSION FUTURES DATA • VWAP NOT AVAILABLE/);
});

test("live scanner keeps the 429-safe full-scan cycle serialized with a two-minute post-scan pause", () => {
  assert.match(scannerSource, /const REFRESH_MS = 2 \* 60 \* 1000/);
  assert.match(scannerSource, /scans serialized with a shorter 2-minute quiet period/);
  assert.match(scannerSource, /rateLimitCooldownUntil - Date\.now\(\)/);
});


test("directional futures confirmation summary includes valid confirmations with below-average volume", () => {
  const scanner = globalThis.MultiIndexScanner;
  const rows = [
    { index: "NIFTY", futuresStatus: "BEARISH VWAP CONFIRM • VOLUME BELOW AVERAGE" },
    { index: "NIFTY", futuresStatus: "BEARISH VWAP CONFIRM • VOLUME BELOW AVERAGE" },
    { index: "BANKNIFTY", futuresStatus: "BULLISH VWAP CONFIRM • VOLUME BELOW AVERAGE" },
    { index: "FINNIFTY", futuresStatus: "FUTURES DIRECTION CONFLICT" },
    { index: "SENSEX", futuresStatus: "BULLISH VWAP CONFIRM" },
    { index: "BANKEX", futuresStatus: "BANKEX NO CURRENT-SESSION FUTURES DATA • VWAP NOT AVAILABLE" }
  ];
  assert.equal(scanner.countDirectionalFutureConfirmations(rows), 3,
    "count each index once even when multiple timeframes confirm and volume is below average");
});


test("ready futures volume diagnostics declare the latest candle timestamp only once", () => {
  const start = scannerSource.indexOf('return {\n      status: "READY",\n      vwapByCandle,\n      vwap: totalPriceVolume / totalVolume,');
  const end = scannerSource.indexOf("\n    };", start);
  assert.ok(start >= 0 && end > start, "ready futures diagnostics result must exist");
  const block = scannerSource.slice(start, end);
  assert.equal((block.match(/latestTime: latest\.time/g) || []).length, 1);
});
