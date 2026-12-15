"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Scanner = require("../multi-market-config.js");

test("scanner registry covers all requested index families and supported minute frames", () => {
  assert.deepEqual(Scanner.INDEXES.map(item => item.id),
    ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"]);
  assert.deepEqual(Scanner.MINUTE_TIMEFRAMES, [1, 2, 3, 5, 10, 15, 30, 60, 120, 240]);
});

test("instrument discovery requires one exact exchange-scoped master match", () => {
  const master = [
    { segment: "NSE_INDEX", trading_symbol: "Nifty 50", instrument_key: "NSE_INDEX|Nifty 50" },
    { segment: "NSE_INDEX", trading_symbol: "Nifty Bank", instrument_key: "NSE_INDEX|Nifty Bank" },
    { segment: "BSE_INDEX", trading_symbol: "SENSEX", instrument_key: "BSE_INDEX|SENSEX" },
    { segment: "BSE_INDEX", trading_symbol: "BANKEX", instrument_key: "BSE_INDEX|BANKEX" }
  ];
  const result = Scanner.resolveIndexInstrument(master);
  assert.equal(result.find(item => item.id === "NIFTY").instrumentKey, "NSE_INDEX|Nifty 50");
  assert.equal(result.find(item => item.id === "SENSEX").instrumentKey, "BSE_INDEX|SENSEX");
  assert.equal(result.find(item => item.id === "FINNIFTY").status, "INSTRUMENT_NOT_FOUND");
  const ambiguous = Scanner.resolveIndexInstrument([
    ...master,
    { segment: "NSE_INDEX", trading_symbol: "NIFTY 50", instrument_key: "DUPLICATE" }
  ]);
  assert.equal(ambiguous.find(item => item.id === "NIFTY").status, "AMBIGUOUS_INSTRUMENT");
  assert.equal(ambiguous.find(item => item.id === "NIFTY").instrumentKey, null);
});

test("scan planner schedules every resolved index across every supported timeframe", () => {
  const resolved = Scanner.INDEXES.map(item => ({
    id: item.id, exchange: item.exchange, instrumentKey: item.id + "_KEY", status: "INSTRUMENT_RESOLVED"
  }));
  const plan = Scanner.buildScanPlan(resolved);
  assert.equal(plan.length, 6 * 10);
  assert.equal(plan.filter(item => item.index === "SENSEX").length, 10);
  assert.equal(plan.filter(item => item.interval === 240).length, 6);
  assert.ok(plan.every(item => item.status === "PENDING_VALIDATED_FEED"));
});

test("scan planner never schedules unresolved indexes or unsupported intervals", () => {
  const plan = Scanner.buildScanPlan([
    { id: "NIFTY", instrumentKey: "NIFTY_KEY", status: "INSTRUMENT_RESOLVED" },
    { id: "BANKNIFTY", instrumentKey: null, status: "INSTRUMENT_NOT_FOUND" }
  ], [1, 5, 999, 5]);
  assert.deepEqual(plan.map(item => [item.index, item.interval]), [["NIFTY", 1], ["NIFTY", 5]]);
});

test("candle validator rejects stale, wrong-instrument, malformed and short snapshots", () => {
  const now = Date.parse("2026-12-15T10:00:00Z");
  const candles = Array.from({ length: 60 }, (_, i) => [
    new Date(now - (60 - i) * 60000).toISOString(), 100, 102, 99, 101, 1000
  ]);
  const payload = {
    ok: true, provider: "UPSTOX", instrumentKey: "NSE_INDEX|Nifty 50", interval: 1,
    receivedAt: new Date(now).toISOString(), data: { data: { candles } }
  };
  assert.equal(Scanner.validateCandleSnapshot(payload, payload.instrumentKey, 1, now).valid, true);
  assert.equal(Scanner.validateCandleSnapshot(payload, "OTHER", 1, now).reason, "FEED_IDENTITY_OR_SHAPE_MISMATCH");
  assert.equal(Scanner.validateCandleSnapshot({ ...payload, receivedAt: new Date(now - 180000).toISOString() },
    payload.instrumentKey, 1, now).reason, "FEED_STALE_OR_FUTURE_DATED");
  assert.equal(Scanner.validateCandleSnapshot({ ...payload, data: { data: { candles: candles.slice(0, 10) } } },
    payload.instrumentKey, 1, now).reason, "INSUFFICIENT_CANDLE_HISTORY");
  const bad = candles.map(row => [...row]);
  bad[5][2] = 90;
  assert.equal(Scanner.validateCandleSnapshot({ ...payload, data: { data: { candles: bad } } },
    payload.instrumentKey, 1, now).reason, "INVALID_OHLC_OR_CHRONOLOGY");
});
