"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ema, rsi, macd, adx, evaluateLiveSetup, heavyweightConfirmation, evaluateIntradayRelativeVolume } = require("../market-math.js");

function futureVolumeBar(day, time, volume) {
  const timestamp = new Date(day + "T" + time + ":00+05:30").toISOString();
  return { timestamp, open: 100, high: 101, low: 99, close: 100.5, volume };
}

test("relative futures volume compares the latest completed candle with the same time slot in prior sessions", () => {
  const now = Date.parse("2026-12-17T09:28:00+05:30");
  const rows = [
    futureVolumeBar("2026-12-11", "09:20", 1000),
    futureVolumeBar("2026-12-14", "09:20", 1100),
    futureVolumeBar("2026-12-15", "09:20", 900),
    futureVolumeBar("2026-12-16", "09:20", 1000),
    futureVolumeBar("2026-12-17", "09:20", 1300),
    // The in-progress 09:25 candle must not replace the completed 09:20 bar.
    futureVolumeBar("2026-12-17", "09:25", 9000)
  ];
  const result = evaluateIntradayRelativeVolume(rows, now);
  assert.equal(result.available, true);
  assert.equal(result.volumeAvailable, true);
  assert.equal(result.volumeOK, true);
  assert.equal(result.latestVolume, 1300);
  assert.equal(result.historicalSamples, 4);
  assert.equal(result.averageVolume, 1000);
});

test("relative futures volume rejects below-average volume without blocking valid history", () => {
  const now = Date.parse("2026-12-17T09:28:00+05:30");
  const rows = [
    futureVolumeBar("2026-12-11", "09:20", 1000),
    futureVolumeBar("2026-12-14", "09:20", 1100),
    futureVolumeBar("2026-12-15", "09:20", 900),
    futureVolumeBar("2026-12-16", "09:20", 1000),
    futureVolumeBar("2026-12-17", "09:20", 800)
  ];
  const result = evaluateIntradayRelativeVolume(rows, now);
  assert.equal(result.available, true);
  assert.equal(result.volumeOK, false);
});

test("relative futures volume remains unavailable without three prior same-time sessions", () => {
  const now = Date.parse("2026-12-17T09:28:00+05:30");
  const rows = [
    futureVolumeBar("2026-12-15", "09:20", 900),
    futureVolumeBar("2026-12-16", "09:20", 1000),
    futureVolumeBar("2026-12-17", "09:20", 1200)
  ];
  const result = evaluateIntradayRelativeVolume(rows, now);
  assert.equal(result.available, false);
  assert.equal(result.reason, "INSUFFICIENT_SAME_TIME_VOLUME_HISTORY");
});

test("relative futures volume ignores in-progress and out-of-session bars", () => {
  const now = Date.parse("2026-12-17T09:28:00+05:30");
  const rows = [
    futureVolumeBar("2026-12-11", "09:20", 1000),
    futureVolumeBar("2026-12-14", "09:20", 1100),
    futureVolumeBar("2026-12-15", "09:20", 900),
    futureVolumeBar("2026-12-16", "09:20", 1000),
    futureVolumeBar("2026-12-17", "09:25", 2000),
    futureVolumeBar("2026-12-17", "08:55", 99999),
    futureVolumeBar("2026-12-17", "09:20", 1300)
  ];
  const result = evaluateIntradayRelativeVolume(rows, now);
  assert.equal(result.available, true);
  assert.equal(result.latestVolume, 1300);
});

test("relative futures volume respects 15:45 regular and 15:30 expiry cutoffs for NSE and BSE index futures", () => {
  const now = Date.parse("2026-12-17T15:47:00+05:30");
  const nseRows = [
    futureVolumeBar("2026-12-11", "15:40", 900),
    futureVolumeBar("2026-12-14", "15:40", 1000),
    futureVolumeBar("2026-12-15", "15:40", 1100),
    futureVolumeBar("2026-12-16", "15:40", 1000),
    futureVolumeBar("2026-12-17", "15:40", 1400)
  ];
  const nseRegular = evaluateIntradayRelativeVolume(nseRows, now, { sessionEndMinute: 945 });
  assert.equal(nseRegular.available, true);
  assert.equal(nseRegular.latestVolume, 1400);

  const bseClose = evaluateIntradayRelativeVolume(nseRows, now, { sessionEndMinute: 945 });
  assert.equal(bseClose.available, true);
  assert.equal(bseClose.latestVolume, 1400,
    "BSE index futures also include the completed 15:40-starting 5-minute candle after 7 Dec 2026");

  const expiryClose = evaluateIntradayRelativeVolume(nseRows, now, { sessionEndMinute: 930 });
  assert.equal(expiryClose.available, false);
  assert.equal(expiryClose.reason, "NO_COMPLETED_CURRENT_SESSION_VOLUME_CANDLE",
    "expiring index contracts stop trading at 15:30 on expiry day on both exchanges");
});


test("15-minute futures relative volume uses three completed bars and is not vetoed by one quiet final bar", () => {
  const now = Date.parse("2026-12-17T09:38:00+05:30");
  const rows = [];
  for (const day of ["2026-12-11", "2026-12-14", "2026-12-15", "2026-12-16"]) {
    rows.push(futureVolumeBar(day, "09:20", 1000));
    rows.push(futureVolumeBar(day, "09:25", 1000));
    rows.push(futureVolumeBar(day, "09:30", 1000));
  }
  rows.push(futureVolumeBar("2026-12-17", "09:20", 2000));
  rows.push(futureVolumeBar("2026-12-17", "09:25", 2000));
  rows.push(futureVolumeBar("2026-12-17", "09:30", 500));

  const result = evaluateIntradayRelativeVolume(rows, now, { windowBars: 3 });
  assert.equal(result.available, true);
  assert.equal(result.windowBars, 3);
  assert.equal(result.windowMinutes, 15);
  assert.equal(result.latestVolume, 500,
    "the final individual 5-minute bar is below the historical 1,000-share slot average");
  assert.equal(result.currentWindowVolume, 4500);
  assert.equal(result.averageVolume, 3000);
  assert.equal(result.volumeOK, true,
    "the completed 15-minute total is above the same-time historical window average");
  assert.equal(result.historicalSamples, 4);
});

test("15-minute futures relative volume rejects an incomplete current three-candle window", () => {
  const now = Date.parse("2026-12-17T09:38:00+05:30");
  const rows = [];
  for (const day of ["2026-12-11", "2026-12-14", "2026-12-15"]) {
    rows.push(futureVolumeBar(day, "09:20", 1000));
    rows.push(futureVolumeBar(day, "09:25", 1000));
    rows.push(futureVolumeBar(day, "09:30", 1000));
  }
  rows.push(futureVolumeBar("2026-12-17", "09:20", 2000));
  rows.push(futureVolumeBar("2026-12-17", "09:30", 500));
  const result = evaluateIntradayRelativeVolume(rows, now, { windowBars: 3 });
  assert.equal(result.available, false);
  assert.equal(result.reason, "INCOMPLETE_CURRENT_SESSION_VOLUME_WINDOW");
});

test("EMA uses SMA seed and exponential smoothing", () => {
  assert.equal(ema([1, 2, 3, 4, 5], 3), 4);
  assert.equal(ema([1, 2], 3), null);
});

test("Wilder RSI handles rising, falling and flat markets", () => {
  assert.equal(rsi(Array.from({ length: 15 }, (_, i) => i + 1)), 100);
  assert.equal(rsi(Array.from({ length: 15 }, (_, i) => 15 - i)), 0);
  assert.equal(rsi(Array(15).fill(100)), 50);
  assert.equal(rsi(Array(10).fill(100)), null);
});

test("MACD returns finite line, signal and histogram after warmup", () => {
  const result = macd(Array.from({ length: 60 }, (_, i) => 100 + i));
  assert.ok(result);
  assert.ok(Number.isFinite(result.line));
  assert.ok(Number.isFinite(result.signal));
  assert.ok(Number.isFinite(result.hist));
  assert.equal(macd(Array.from({ length: 30 }, (_, i) => i)), null);
});

test("Wilder ADX detects directional and non-directional test series", () => {
  const rising = Array.from({ length: 30 }, (_, i) => ({
    high: 101 + i, low: 99 + i, close: 100 + i
  }));
  const flat = Array.from({ length: 30 }, () => ({
    high: 101, low: 99, close: 100
  }));
  assert.equal(adx(rising, 14), 100);
  assert.equal(adx(flat, 14), 0);
  assert.equal(adx(rising.slice(0, 20), 14), null);
});


test("live setup remains WAIT when required heavyweight confirmation is missing", () => {
  const now = Date.now();
  const candles = Array.from({ length: 60 }, (_, i) => ({
    timestamp: new Date(now - (60 - i) * 5 * 60 * 1000).toISOString(),
    open: 100, high: 101, low: 99, close: 100
  }));
  const result = evaluateLiveSetup({
    now, candles,
    indicators: { e9: 101, e20: 100.8, e50: 100.5, rsi: 58, adx: 24,
      vwap: 99.8, macd: { hist: 0.2 }, volumeAvailable: true, volumeOK: true },
    optionChain: { pcr: 1.2, callDelta: -100, putDelta: 300,
      receivedAt: new Date(now).toISOString(), spot: 100 },
    heavyweights: { available: false }
  });
  assert.equal(result.action, "WAIT");
  assert.ok(result.reasons.some(reason => reason.includes("heavyweight")));
});


test("live setup produces a paper candidate only when every confirmation agrees", () => {
  const now = Date.now();
  const candles = Array.from({ length: 60 }, (_, i) => ({
    timestamp: new Date(now - (60 - i) * 5 * 60 * 1000).toISOString(),
    open: 100, high: 100, low: 99.5, close: 99.8
  }));
  candles[57] = { ...candles[57], low: 99.8 };
  candles[58] = { ...candles[58], open: 100, high: 101, low: 100, close: 100.5 };
  candles[59] = { ...candles[59], open: 100.2, high: 101, low: 100, close: 100.8 };
  const result = evaluateLiveSetup({
    now, candles,
    indicators: { e9: 100.7, e20: 100.5, e50: 100.3, rsi: 58, adx: 24,
      vwap: 100.1, macd: { hist: 0.2 }, volumeAvailable: true, volumeOK: true },
    optionChain: { pcr: 1.2, callDelta: -100, putDelta: 300,
      receivedAt: new Date(now).toISOString(), spot: 100.8,
      comparedExpiries: ["2026-12-17", "2026-12-24"] },
    heavyweights: { available: true, confirmedSide: "BULLISH", receivedAt: new Date(now).toISOString() }
  });
  assert.equal(result.action, "PAPER_CANDIDATE", JSON.stringify(result));
  assert.equal(result.side, "BULLISH");
  assert.ok(result.target > result.entry);
  assert.ok(result.stopLoss < result.entry);
});


test("live setup stays WAIT when only one option expiry is available", () => {
  const now = Date.now();
  const candles = Array.from({ length: 60 }, (_, i) => ({
    timestamp: new Date(now - (60 - i) * 5 * 60 * 1000).toISOString(),
    open: 100, high: 100, low: 99.5, close: 99.8
  }));
  candles[57] = { ...candles[57], low: 99.8 };
  candles[58] = { ...candles[58], open: 100, high: 101, low: 100, close: 100.5 };
  candles[59] = { ...candles[59], open: 100.2, high: 101, low: 100, close: 100.8 };
  const result = evaluateLiveSetup({
    now, candles,
    indicators: { e9: 100.7, e20: 100.5, e50: 100.3, rsi: 58, adx: 24,
      vwap: 100.1, macd: { hist: 0.2 }, volumeAvailable: true, volumeOK: true },
    optionChain: { pcr: 1.2, callDelta: -100, putDelta: 300,
      receivedAt: new Date(now).toISOString(), spot: 100.8,
      comparedExpiries: ["2026-12-17"] },
    heavyweights: { available: true, confirmedSide: "BULLISH", receivedAt: new Date(now).toISOString() }
  });
  assert.equal(result.action, "WAIT");
  assert.ok(result.reasons.includes("Current + next expiry comparison incomplete"));
});


test("heavyweight confirmation requires 10 quotes and weighted breadth agreement", () => {
  const bullish = Array.from({ length: 10 }, (_, i) => ({
    weight: 5 + i, changePct: i < 8 ? 0.2 : -0.05
  }));
  const result = heavyweightConfirmation(bullish);
  assert.equal(result.available, true);
  assert.equal(result.confirmedSide, "BULLISH");
  assert.equal(result.advancers, 8);
  assert.equal(heavyweightConfirmation(bullish.slice(0, 9)).available, false);
});

test("paper exit evaluator prioritizes stop loss if both levels fall inside one candle", () => {
  const { evaluatePaperExit } = require("../market-math.js");
  const result = evaluatePaperExit(
    { side: "BULLISH", entry: 100, target: 115, stopLoss: 90, adverseBars: 0 },
    { open: 100, high: 116, low: 89, close: 105 },
    {}
  );
  assert.equal(result.action, "EXIT");
  assert.equal(result.reason, "STOP_LOSS");
  assert.equal(result.exitPrice, 90);
});

test("paper early exit requires matching RSI divergence and a completed 15-minute reversal", () => {
  const { evaluatePaperExit } = require("../market-math.js");
  const position={side:"BULLISH",entry:100,target:115,stopLoss:90,adverseBars:0};
  const candle={open:102,high:103,low:99,close:100};
  const divergence={type:"BEARISH"};
  assert.equal(evaluatePaperExit(position,candle,{rsiDivergence:divergence,
    fifteenMinuteConfirmation:{side:"BEARISH",confirmed:false}}).action,"HOLD");
  const confirmed=evaluatePaperExit(position,candle,{rsiDivergence:divergence,
    fifteenMinuteConfirmation:{side:"BEARISH",confirmed:true}});
  assert.equal(confirmed.action,"EXIT");assert.equal(confirmed.reason,"EARLY_EXIT");
  assert.equal(evaluatePaperExit({...position,side:"BEARISH"},candle,{rsiDivergence:divergence,
    fifteenMinuteConfirmation:{side:"BEARISH",confirmed:true}}).action,"HOLD");
});

test("paper target exit closes at the fixed target", () => {
  const { evaluatePaperExit } = require("../market-math.js");
  const result = evaluatePaperExit(
    { side: "BEARISH", entry: 100, target: 85, stopLoss: 110, adverseBars: 0 },
    { open: 98, high: 99, low: 84, close: 86 },
    {}
  );
  assert.equal(result.action, "EXIT");
  assert.equal(result.reason, "TARGET");
  assert.equal(result.exitPrice, 85);
});


test("live setup rejects non-chronological or malformed OHLC candles", () => {
  const now = Date.now();
  const candles = Array.from({ length: 60 }, (_, i) => ({
    timestamp: new Date(now - (60 - i) * 5 * 60 * 1000).toISOString(),
    open: 100, high: 101, low: 99, close: 100
  }));
  candles[59] = { ...candles[59], timestamp: candles[58].timestamp };
  const result = evaluateLiveSetup({ now, candles });
  assert.equal(result.action, "WAIT");
  assert.ok(result.reasons.includes("Spot candle OHLC / timestamp sequence is invalid"));
});

test("live setup rejects an option-chain snapshot without a valid spot reference", () => {
  const now = Date.now();
  const candles = Array.from({ length: 60 }, (_, i) => ({
    timestamp: new Date(now - (60 - i) * 5 * 60 * 1000).toISOString(),
    open: 100, high: 101, low: 99, close: 100
  }));
  const result = evaluateLiveSetup({
    now, candles,
    indicators: { e9: 101, e20: 100.8, e50: 100.5, rsi: 58, adx: 24,
      vwap: 99.8, macd: { hist: 0.2 }, volumeAvailable: true, volumeOK: true },
    optionChain: { pcr: 1.2, callDelta: -100, putDelta: 300,
      receivedAt: new Date(now).toISOString(), spot: NaN },
    heavyweights: { available: true, confirmedSide: "BULLISH" }
  });
  assert.equal(result.action, "WAIT");
  assert.ok(result.reasons.includes("Option-chain OI / PCR snapshot missing or stale"));
});


test("live setup rejects stale heavyweight confirmation snapshots", () => {
  const now = Date.now();
  const candles = Array.from({ length: 60 }, (_, i) => ({
    timestamp: new Date(now - (60 - i) * 5 * 60 * 1000).toISOString(),
    open: 100, high: 101, low: 99, close: 100
  }));
  const result = evaluateLiveSetup({
    now, candles,
    indicators: { e9: 101, e20: 100.8, e50: 100.5, rsi: 58, adx: 24,
      vwap: 99.8, macd: { hist: 0.2 }, volumeAvailable: true, volumeOK: true },
    optionChain: { pcr: 1.2, callDelta: -100, putDelta: 300,
      receivedAt: new Date(now).toISOString(), spot: 100 },
    heavyweights: { available: true, confirmedSide: "BULLISH",
      receivedAt: new Date(now - 61000).toISOString() }
  });
  assert.equal(result.action, "WAIT");
  assert.ok(result.reasons.includes("NIFTY heavyweight-stock quote feed is missing or stale"));
});


test("paper position closes at the final completed candle when the market session ends", () => {
  const { evaluatePaperExit } = require("../market-math.js");
  const result = evaluatePaperExit(
    { side: "BULLISH", entry: 100, target: 115, stopLoss: 90, adverseBars: 0 },
    { open: 104, high: 108, low: 102, close: 106 },
    {},
    { marketClosed: true }
  );
  assert.equal(result.action, "EXIT");
  assert.equal(result.reason, "MARKET_CLOSE");
  assert.equal(result.exitPrice, 106);
});


test("option contract selector rejects missing or illiquid bid-ask quotes", () => {
  const { selectOptionContract } = require("../market-math.js");
  const rows = [{
    expiry: "2026-12-17", strikePrice: 25900,
    call: { instrumentKey: "NSE_FO|CE1", lotSize: 75, ltp: 100, bidPrice: 99, askPrice: 101,
      bidQty: 10, askQty: 12, volume: 5000, oi: 100000, previousOi: 90000 },
    put: { instrumentKey: "NSE_FO|PE1", lotSize: 75, ltp: 90, bidPrice: 0, askPrice: 0,
      bidQty: 0, askQty: 0, volume: 5000, oi: 100000, previousOi: 90000 }
  }];
  const now = Date.parse("2026-12-15T10:00:00+05:30");
  assert.equal(selectOptionContract(rows, "BULLISH", 25910, { now }).contract.optionType, "CE");
  assert.equal(selectOptionContract(rows, "BEARISH", 25910, { now }).available, false);
});

test("option contract selector prefers tighter spread and near-ATM liquid contracts", () => {
  const { selectOptionContract } = require("../market-math.js");
  const rows = [
    { expiry: "2026-12-17", strikePrice: 25900, call: { instrumentKey: "A", lotSize: null, ltp: 100, bidPrice: 99, askPrice: 101,
      bidQty: 10, askQty: 10, volume: 10000, oi: 100000 }, put: {} },
    { expiry: "2026-12-17", strikePrice: 25950, call: { instrumentKey: "B", lotSize: 50, ltp: 80, bidPrice: 79, askPrice: 81,
      bidQty: 100, askQty: 100, volume: 20000, oi: 200000 }, put: {} }
  ];
  const result = selectOptionContract(rows, "BULLISH", 25948, {
    now: Date.parse("2026-12-15T10:00:00+05:30")
  });
  assert.equal(result.available, true);
  assert.equal(result.contract.instrumentKey, "B");
  assert.ok(result.contract.spreadPct < 3);
});

test("option contract selector allows expiry-day contracts but rejects expired contracts", () => {
  const { selectOptionContract } = require("../market-math.js");
  const now = Date.parse("2026-12-15T10:00:00+05:30");
  const quote = {
    instrumentKey: "NSE_FO|CE1", lotSize: 50, ltp: 100, bidPrice: 99, askPrice: 101,
    bidQty: 100, askQty: 100, volume: 5000, oi: 100000
  };
  const sameDay = [{
    expiry: "2026-12-15", strikePrice: 25900, call: quote
  }];
  const expired = [{
    expiry: "2026-12-14", strikePrice: 25900, call: quote
  }];
  assert.equal(selectOptionContract(sameDay, "BULLISH", 25900, { now }).available, true);
  assert.equal(selectOptionContract(sameDay, "BULLISH", 25900, { now }).contract.optionType, "CE");
  assert.equal(selectOptionContract(expired, "BULLISH", 25900, { now }).available, false);
});

test("option premium exit uses premium levels and underlying reversal", () => {
  const { evaluateOptionPremiumExit } = require("../market-math.js");
  const position = { entryPremium: 100, targetPremium: 130, stopLossPremium: 80 };
  assert.equal(evaluateOptionPremiumExit(position, 79).reason, "STOP_LOSS");
  assert.equal(evaluateOptionPremiumExit(position, 131).reason, "TARGET");
  assert.equal(evaluateOptionPremiumExit(position, 95, { underlyingReversal: true }).reason, "EARLY_EXIT");
  assert.equal(evaluateOptionPremiumExit(position, 95).action, "HOLD");
});


test("option selector compares expiries and prefers lower relative theta when other quality is similar", () => {
  const { selectOptionContract } = require("../market-math.js");
  const base = { lotSize: 50, ltp: 100, bidPrice: 99, askPrice: 101, bidQty: 100, askQty: 100, volume: 50000, oi: 200000, delta: 0.5, gamma: 0.01, vega: 0.2, iv: 15 };
  const rows = [
    { expiry: "2026-12-15", strikePrice: 25900, call: { ...base, instrumentKey: "CURRENT", theta: -8 } },
    { expiry: "2026-12-22", strikePrice: 25900, call: { ...base, instrumentKey: "NEXT", theta: -2 } }
  ];
  const result = selectOptionContract(rows, "BULLISH", 25900, { now: Date.parse("2026-12-15T10:00:00+05:30") });
  assert.equal(result.available, true);
  assert.equal(result.contract.instrumentKey, "NEXT");
  assert.deepEqual(result.expiriesCompared.sort(), ["2026-12-15", "2026-12-22"]);
  assert.equal(result.contract.greeksAvailable, true);
});


test("live setup gives a precise WAIT reason when futures volume is at or below average", () => {
  const now = Date.now();
  const candles = Array.from({ length: 60 }, (_, i) => ({
    timestamp: new Date(now - (60 - i) * 5 * 60 * 1000).toISOString(),
    open: 100, high: 101, low: 99, close: 100
  }));
  const result = evaluateLiveSetup({
    now, candles,
    indicators: { e9: 101, e20: 100.8, e50: 100.5, rsi: 58, adx: 24,
      vwap: 99.8, macd: { hist: 0.2 }, volumeAvailable: true, volumeOK: false },
    optionChain: { pcr: 1.2, callDelta: -100, putDelta: 300,
      receivedAt: new Date(now).toISOString(), spot: 100,
      comparedExpiries: ["2026-12-17", "2026-12-24"] },
    heavyweights: { available: true, confirmedSide: "BULLISH", receivedAt: new Date(now).toISOString() }
  });
  assert.equal(result.action, "WAIT");
  assert.ok(result.reasons.includes("Latest completed futures volume is at or below its 20-candle average"));
});


test("option selector carries the official contract lot size without guessing", () => {
  const { selectOptionContract } = require("../market-math.js");
  const now = Date.parse("2026-12-15T10:00:00+05:30");
  const quote = {
    instrumentKey: "NSE_FO|CE1", lotSize: 75,
    ltp: 100, bidPrice: 99, askPrice: 101,
    bidQty: 100, askQty: 100, volume: 5000, oi: 100000
  };
  const rows = [{ expiry: "2026-12-17", strikePrice: 25900, call: quote }];
  const selected = selectOptionContract(rows, "BULLISH", 25900, { now });
  assert.equal(selected.available, true);
  assert.equal(selected.contract.lotSize, 75);

  const withoutLot = selectOptionContract([{
    expiry: "2026-12-17", strikePrice: 25900,
    call: { ...quote, lotSize: null }
  }], "BULLISH", 25900, { now });
  assert.equal(withoutLot.available, false);
  assert.equal(withoutLot.reason, "OFFICIAL_OPTION_LOT_SIZE_NOT_READY");

  const alternative = selectOptionContract([
    { expiry: "2026-12-17", strikePrice: 25900,
      call: { ...quote, lotSize: null, instrumentKey: "MISSING-LOT" } },
    { expiry: "2026-12-17", strikePrice: 25950,
      call: { ...quote, lotSize: 50, instrumentKey: "VERIFIED-LOT" } }
  ], "BULLISH", 25900, { now });
  assert.equal(alternative.available, true);
  assert.equal(alternative.contract.instrumentKey, "VERIFIED-LOT");
  assert.equal(alternative.contract.lotSize, 50);

  const noLotFarStrike = selectOptionContract([{
    expiry: "2026-12-17", strikePrice: 27000,
    call: { ...quote, lotSize: null, instrumentKey: "FAR-NO-LOT" }
  }], "BULLISH", 25900, { now });
  assert.equal(noLotFarStrike.available, false);
  assert.notEqual(noLotFarStrike.reason, "OFFICIAL_OPTION_LOT_SIZE_NOT_READY");
});


test("official option lot P&L multiplies premium change by lot size and number of lots", () => {
  const { calculateOptionLotPnl } = require("../market-math.js");
  const oneLot = calculateOptionLotPnl(100, 120, 75, 1);
  assert.equal(oneLot.available, true);
  assert.equal(oneLot.quantity, 75);
  assert.equal(oneLot.entryValue, 7500);
  assert.equal(oneLot.exitValue, 9000);
  assert.equal(oneLot.grossPnl, 1500);
  assert.equal(oneLot.chargesIncluded, false);

  const twoLots = calculateOptionLotPnl(100, 90, 40, 2);
  assert.equal(twoLots.quantity, 80);
  assert.equal(twoLots.entryValue, 8000);
  assert.equal(twoLots.exitValue, 7200);
  assert.equal(twoLots.grossPnl, -800);
});

test("option lot P&L refuses missing, fractional or invalid official lot sizes", () => {
  const { calculateOptionLotPnl } = require("../market-math.js");
  for (const lotSize of [null, undefined, 0, -10, 50.5, "unknown"]) {
    assert.equal(calculateOptionLotPnl(100, 120, lotSize, 1).available, false);
  }
  assert.equal(calculateOptionLotPnl(100, 120, 50, 0).available, false);
  assert.equal(calculateOptionLotPnl(0, 120, 50, 1).available, false);
});


test("paper exit ignores a normal bullish pullback while bearish CE/PE thesis remains intact", () => {
  const { evaluatePaperExit } = require("../market-math.js");
  const position = { side: "BEARISH", entry: 100, target: 90, stopLoss: 105, adverseBars: 0 };
  const result = evaluatePaperExit(position,
    { open: 100, high: 102, low: 99, close: 101 },
    { e9: 100.5, e20: 101, rsi: 49, macd: { hist: -0.2 } });
  assert.equal(result.action, "HOLD");
  assert.equal(result.reason, null);
  assert.equal(result.adverseBars, 0);
});

test("paper exit requires two consecutive fully confirmed adverse candles for EARLY EXIT", () => {
  const { evaluatePaperExit } = require("../market-math.js");
  const position = { side: "BEARISH", entry: 100, target: 90, stopLoss: 105, adverseBars: 0 };
  const adverse = { open: 100, high: 102, low: 99, close: 101 };
  const indicators = { e9: 100.5, e20: 100.4, rsi: 60, macd: { hist: 0.1 } };
  const first = evaluatePaperExit(position, adverse, indicators);
  assert.equal(first.action, "HOLD");
  assert.equal(first.adverseBars, 1);
  const second = evaluatePaperExit({ ...position, adverseBars: first.adverseBars }, adverse, indicators);
  assert.equal(second.action, "EXIT");
  assert.equal(second.reason, "EARLY_EXIT");
});

test("paper exit resets reversal confirmation after a non-adverse candle", () => {
  const { evaluatePaperExit } = require("../market-math.js");
  const position = { side: "BEARISH", entry: 100, target: 90, stopLoss: 105, adverseBars: 1 };
  const neutral = evaluatePaperExit(position,
    { open: 100, high: 101, low: 98, close: 99 },
    { e9: 100, e20: 100.5, rsi: 48, macd: { hist: -0.1 } });
  assert.equal(neutral.action, "HOLD");
  assert.equal(neutral.adverseBars, 0);
});

test("paper exit applies the same confirmed-reversal rule to bullish positions", () => {
  const { evaluatePaperExit } = require("../market-math.js");
  const position = { side: "BULLISH", entry: 100, target: 110, stopLoss: 95, adverseBars: 0 };
  const adverse = { open: 100, high: 101, low: 98, close: 99 };
  const indicators = { e9: 99.5, e20: 99.6, rsi: 40, macd: { hist: -0.1 } };
  const first = evaluatePaperExit(position, adverse, indicators);
  assert.equal(first.action, "HOLD");
  assert.equal(first.adverseBars, 1);
  const second = evaluatePaperExit({ ...position, adverseBars: first.adverseBars }, adverse, indicators);
  assert.equal(second.action, "EXIT");
  assert.equal(second.reason, "EARLY_EXIT");
});


test("paper early reversal defers when fresh futures VWAP is required but missing", () => {
  const { evaluatePaperExit } = require("../market-math.js");
  const position = { side: "BEARISH", entry: 100, target: 90, stopLoss: 110, adverseBars: 1 };
  const adverse = { open: 100, high: 102, low: 99, close: 101 };
  const indicators = { e9: 100.5, e20: 100.4, rsi: 60, macd: { hist: 0.1 } };
  const missing = evaluatePaperExit(position, adverse, indicators, { requireFreshVwap: true });
  assert.equal(missing.action, "HOLD");
  assert.equal(missing.adverseBars, 1,
    "missing VWAP must not reset or increment the completed-candle reversal streak");
  const fresh = evaluatePaperExit(position, adverse, { ...indicators, vwap: 100 }, { requireFreshVwap: true });
  assert.equal(fresh.action, "EXIT");
  assert.equal(fresh.reason, "EARLY_EXIT");
});


test("Greek premium projection maps the underlying CE target and stop into premium levels", () => {
  const { projectOptionPremiumLevels } = require("../market-math.js");
  const now = Date.parse("2026-12-16T10:00:00+05:30");
  const result = projectOptionPremiumLevels({
    side: "BULLISH", entryPremium: 100, spot: 25755,
    targetSpot: 25855, stopSpot: 25680,
    delta: 0.5, gamma: 0.0005,
    greeksSpot: 25755,
    greeksReceivedAt: new Date(now).toISOString(), now
  });
  assert.equal(result.available, true);
  assert.equal(result.targetPremium, 152.5);
  assert.equal(result.projectedStopPremium, 63.91);
  assert.equal(result.stopLossPremium, 80,
    "the projected stop must never widen the existing 20% emergency premium loss ceiling");
  assert.equal(result.rewardRisk, 2.63);
});

test("Greek premium projection applies the correct negative delta for a PE downside target", () => {
  const { projectOptionPremiumLevels } = require("../market-math.js");
  const now = Date.parse("2026-12-16T10:00:00+05:30");
  const result = projectOptionPremiumLevels({
    side: "BEARISH", entryPremium: 100, spot: 25755,
    targetSpot: 25645, stopSpot: 25820,
    delta: -0.5, gamma: 0.0005,
    greeksSpot: 25755,
    greeksReceivedAt: new Date(now).toISOString(), now
  });
  assert.equal(result.available, true);
  assert.equal(result.targetPremium, 158.03);
  assert.equal(result.stopLossPremium, 80);
  assert.equal(result.rewardRisk, 2.9);
});

test("Greek premium projection fails closed for stale Greeks, mismatched spot and invalid directional Greeks", () => {
  const { projectOptionPremiumLevels } = require("../market-math.js");
  const now = Date.parse("2026-12-16T10:00:00+05:30");
  const base = {
    side: "BULLISH", entryPremium: 100, spot: 25755,
    targetSpot: 25855, stopSpot: 25680,
    delta: 0.5, gamma: 0.0005, greeksSpot: 25755,
    greeksReceivedAt: new Date(now).toISOString(), now
  };
  assert.equal(projectOptionPremiumLevels({
    ...base, greeksReceivedAt: new Date(now - 180000).toISOString()
  }).reason, "OPTION_GREEKS_STALE_OR_UNVERIFIED");
  assert.equal(projectOptionPremiumLevels({
    ...base, greeksSpot: 25600
  }).reason, "OPTION_GREEKS_SPOT_REFERENCE_STALE");
  assert.equal(projectOptionPremiumLevels({
    ...base, delta: -0.5
  }).reason, "OPTION_GREEKS_DIRECTION_OR_RANGE_INVALID");
  assert.equal(projectOptionPremiumLevels({
    ...base, gamma: -0.001
  }).reason, "OPTION_GREEKS_DIRECTION_OR_RANGE_INVALID");
});

test("Greek premium projection rejects a projected reward below 1.5R", () => {
  const { projectOptionPremiumLevels } = require("../market-math.js");
  const now = Date.parse("2026-12-16T10:00:00+05:30");
  const result = projectOptionPremiumLevels({
    side: "BULLISH", entryPremium: 100, spot: 25755,
    targetSpot: 25810, stopSpot: 25680,
    delta: 0.3, gamma: 0.0001,
    greeksSpot: 25755,
    greeksReceivedAt: new Date(now).toISOString(), now
  });
  assert.equal(result.available, false);
  assert.equal(result.reason, "OPTION_PREMIUM_REWARD_RISK_BELOW_1_5");
});
