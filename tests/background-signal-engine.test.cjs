"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const INDEXES = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"];
const TIMEFRAMES = [1, 2, 3, 5, 10, 15, 30, 60, 120, 240];

async function loadEngine() {
  return import("../cloudflare/background-signal-engine.mjs");
}

function makeScanner(options = {}) {
  const calls = {
    fetchOne: [],
    options: [],
    futures: [],
    breadth: [],
    apply: 0,
    freshness: 0,
    events: []
  };
  const scanner = {
    async fetchOne(index, interval) {
      calls.fetchOne.push(index + "|" + interval);
      calls.events.push("candle:" + index + "|" + interval);
      if (options.missingFiveMinute === index && interval === 5) {
        return {
          index, interval, status: "DATA NOT READY", rsi: null, close: null,
          candleCount: 0, lastCandleAt: null, candles: [], reason: "FIXTURE_MISSING_5M"
        };
      }
      return {
        index, interval, status: "BULLISH BIAS", rsi: 61, close: 25000 + interval,
        candleCount: 60,
        lastCandleAt: new Date(Date.now() - interval * 60000).toISOString(),
        candles: [{ timestamp: "raw-candle-fixture", open: 1, high: 2, low: 1, close: 2 }],
        instrumentKey: "PRIVATE_RAW_INSTRUMENT_KEY"
      };
    },
    async fetchOptionStatus(index, expectedSpot) {
      calls.options.push(index);
      calls.events.push("options:" + index);
      assert.ok(Number.isFinite(expectedSpot));
      return {
        status: "TWO EXPIRY RESPONSES RECEIVED",
        chains: [{ expiry: "2026-12-31", data: [{ oi: 999999, bid: 100, ask: 101, ltp: 100.5 }] }]
      };
    },
    async fetchFutureConfirmation(index, expectedSpot) {
      calls.futures.push(index);
      calls.events.push("futures:" + index);
      assert.ok(Number.isFinite(expectedSpot));
      return { status: "FUTURES VWAP READY", vwap: 1, futureClose: 2, receivedAt: new Date().toISOString() };
    },
    async fetchBreadth(index) {
      calls.breadth.push(index);
      calls.events.push("breadth:" + index);
      return { valid: true, mode: "WEIGHTED_CONSTITUENT", status: "BULLISH BREADTH CONFIRM" };
    },
    applyCandidateAnalysis(row, rows, optionMap, futuresMap, breadthMap, now) {
      calls.apply++;
      const option = optionMap.get(row.index);
      const futures = futuresMap.get(row.index);
      const breadth = breadthMap.get(row.index);
      if (!options.omitReadinessFields) {
        row.optionStatus = option.status;
        row.futuresStatus = futures.status;
        row.breadthStatus = breadth.status;
        row.breadthValid = breadth.valid === true;
        row.breadthMode = breadth.mode;
        row.breadthSignalGrade = breadth.mode === "WEIGHTED_CONSTITUENT";
      }
      row.signalStatus = "WAIT • NO FIXTURE SIGNAL";
      if (row.index === "NIFTY" && row.interval === 5 &&
          option.status === "TWO EXPIRY RESPONSES RECEIVED" &&
          futures.status === "FUTURES VWAP READY" && breadth.valid === true) {
        row.signalStatus = "BUY CE";
        row.selectedContract = "25000 CE • 2026-12-31 • Spot E 25005 / SL 24900 / T 25162";
        row.optionAnalysis = {
          action: "PRELIMINARY_CANDIDATE",
          side: "BULLISH",
          optionType: "CE",
          validatedAt: new Date(now).toISOString(),
          contract: {
            instrumentKey: "PRIVATE_RAW_OPTION_KEY",
            strikePrice: 25000,
            optionType: "CE",
            expiry: "2026-12-31",
            bid: 100,
            ask: 101,
            ltp: 100.5,
            oi: 999999
          },
          underlyingPlan: { entry: 25005, stopLoss: 24900, target: 25162, riskPct: 0.4, rewardRisk: 1.5 }
        };
      }
      return row.signalStatus.startsWith("BUY ");
    },
    isFreshSignalCandidate(row, now) {
      calls.freshness++;
      const validatedAt = Date.parse(row.optionAnalysis?.validatedAt || "");
      const candleAt = Date.parse(row.lastCandleAt || "");
      const age = now - validatedAt;
      const candleAge = now - (candleAt + Number(row.interval) * 60000);
      return ["BUY CE", "BUY PE"].includes(row.signalStatus) &&
        row.optionAnalysis?.action === "PRELIMINARY_CANDIDATE" &&
        Number.isFinite(validatedAt) && age >= -30000 && age <= 120000 &&
        Number.isFinite(candleAt) && candleAge >= -30000 &&
        candleAge <= Math.max(2, Number(row.interval) * 2) * 60000;
    }
  };
  return { scanner, calls };
}

test("background engine fetches 60 timeframe rows and applies existing validation hooks", async () => {
  const { runBackgroundSignalScan } = await loadEngine();
  const { scanner, calls } = makeScanner();
  const snapshot = await runBackgroundSignalScan({ scanner, concurrency: 3 });

  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.status, "COMPLETED");
  assert.equal(snapshot.indexCount, 6);
  assert.equal(snapshot.timeframeCount, 10);
  assert.equal(snapshot.rowCount, 60);
  assert.equal(snapshot.validTechnicalRows, 60);
  assert.equal(snapshot.weightedBreadthReady, 6);
  assert.equal(snapshot.signalCount, 1);
  assert.deepEqual(snapshot.summary, { buyCe: 1, buyPe: 0, waiting: 59, dataNotReady: 0 });
  assert.equal(snapshot.signals[0].index, "NIFTY");
  assert.equal(snapshot.signals[0].interval, 5);
  assert.equal(snapshot.signals[0].signalStatus, "BUY CE");

  assert.deepEqual(
    calls.events.slice(0, 6),
    INDEXES.map(index => "candle:" + index + "|5"),
    "all six primary 5m spot feeds must be fetched first"
  );
  const firstAuxiliary = calls.events.findIndex(value =>
    /^(options|futures|breadth):/.test(value)
  );
  const firstContextCandle = calls.events.findIndex(value => {
    if (!value.startsWith("candle:")) return false;
    return Number(value.split("|")[1]) !== 5;
  });
  assert.ok(firstAuxiliary >= 6, "auxiliary checks must follow the complete 5m batch");
  assert.ok(firstAuxiliary < firstContextCandle,
    "options/futures/breadth checks must not wait for the other 54 timeframes");

  assert.equal(calls.fetchOne.length, 60);
  assert.equal(new Set(calls.fetchOne).size, 60);
  assert.deepEqual([...calls.options].sort(), [...INDEXES].sort());
  assert.deepEqual([...calls.futures].sort(), [...INDEXES].sort());
  assert.deepEqual([...calls.breadth].sort(), [...INDEXES].sort());
  assert.equal(calls.apply, 60);
  assert.equal(calls.freshness, 60);

  const serialized = JSON.stringify(snapshot);
  for (const prohibited of ["candles", "PRIVATE_RAW_INSTRUMENT_KEY", "PRIVATE_RAW_OPTION_KEY", "999999", "\"bid\"", "\"ask\"", "\"ltp\"", "\"oi\""]) {
    assert.equal(serialized.includes(prohibited), false, "snapshot must not contain " + prohibited);
  }
  assert.equal(snapshot.signals[0].optionAnalysis.contract.strikePrice, 25000);
  assert.equal(snapshot.signals[0].optionAnalysis.contract.optionType, "CE");
  assert.equal(snapshot.signals[0].optionAnalysis.underlyingPlan.stopLoss, 24900);
  assert.equal(snapshot.rows.length, 60);
});

test("background engine suppresses auxiliary option/futures/breadth requests without a valid fresh 5m spot", async () => {
  const { runBackgroundSignalScan } = await loadEngine();
  const { scanner, calls } = makeScanner({ missingFiveMinute: "NIFTY" });
  const snapshot = await runBackgroundSignalScan({ scanner, concurrency: 4 });

  assert.equal(snapshot.rowCount, 60);
  assert.equal(snapshot.rows.find(row => row.index === "NIFTY" && row.interval === 5).signalStatus.startsWith("WAIT"), true);
  assert.equal(calls.options.includes("NIFTY"), false);
  assert.equal(calls.futures.includes("NIFTY"), false);
  assert.equal(calls.breadth.includes("NIFTY"), false);
  assert.equal(calls.options.length, 5);
  assert.equal(calls.futures.length, 5);
  assert.equal(calls.breadth.length, 5);
});

test("background engine refuses to run with incomplete scanner dependencies", async () => {
  const { runBackgroundSignalScan } = await loadEngine();
  await assert.rejects(
    runBackgroundSignalScan({ scanner: {} }),
    /BACKGROUND_SCANNER_DEPENDENCIES_NOT_READY/
  );
});

test("background engine preserves shared feed readiness on rows that exit early", async () => {
  const { runBackgroundSignalScan } = await loadEngine();
  const { scanner } = makeScanner({ omitReadinessFields: true });
  const snapshot = await runBackgroundSignalScan({ scanner, concurrency: 3 });

  const row = snapshot.rows.find(item => item.index === "BANKNIFTY" && item.interval === 5);
  assert.equal(row.optionStatus, "TWO EXPIRY RESPONSES RECEIVED");
  assert.equal(row.futuresStatus, "FUTURES VWAP READY");
  assert.equal(row.breadthValid, true);
  assert.equal(row.breadthMode, "WEIGHTED_CONSTITUENT");
  assert.equal(row.breadthSignalGrade, true);
  assert.equal(row.breadthStatus, "BULLISH BREADTH CONFIRM");
});
