"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const paperTrading = require("../multi-index-paper-trading.js");
const { buildPosition, isFreshQuote, updateUnderlyingState, completedStatus } = paperTrading;
const { ema, rsi, macd } = require("../market-math.js");
const marketMath = require("../market-math.js");

const now = Date.parse("2026-12-18T13:15:00+05:30");

function candidate(index, optionType = "CE", interval = 5) {
  const side = optionType === "CE" ? "BULLISH" : "BEARISH";
  return {
    index, interval, signalStatus: "BUY " + optionType,
    lastCandleAt: new Date(now - interval * 60000).toISOString(),
    fiveMinuteCandleAt: new Date(now - 10 * 60000).toISOString(),
    optionAnalysis: {
      action: "PRELIMINARY_CANDIDATE", side, optionType,
      contract: {
        instrumentKey: "NSE_FO|" + index + "_" + optionType,
        optionType, strikePrice: 25800, expiry: "2026-12-24",
        lotSize: 65, volume: 5000, oi: 100000,
        delta: side === "BULLISH" ? 0.5 : -0.5,
        gamma: 0.0005,
        greeksSpot: 25755,
        greeksReceivedAt: new Date(now).toISOString()
      },
      underlyingPlan: side === "BULLISH"
        ? { entry: 25750, stopLoss: 25680, target: 25855, riskPct: 0.27, rewardRisk: 1.5 }
        : { entry: 25750, stopLoss: 25820, target: 25645, riskPct: 0.27, rewardRisk: 1.5 }
    }
  };
}

function quote(index, type = "CE", overrides = {}) {
  const instrumentKey = "NSE_FO|" + index + "_" + type;
  return {
    instrumentKey, index, symbol: index + " 25800 " + type,
    timestamp: new Date(now).toISOString(),
    lastPrice: 100, bidPrice: 99, askPrice: 100,
    bidQty: 50, askQty: 60, volume: 5000, oi: 100000,
    optionType: type, expiry: "2026-12-24", lotSize: 65,
    ...overrides
  };
}

test("progressive validated signals and blocked setup reasons are retained in local audit while entries are locked", () => {
  paperTrading.start({ allowNewEntries: false });
  try {
    const signal = candidate("NIFTY", "CE", 5);
    signal.optionAnalysis.validatedAt = new Date(now).toISOString();
    signal.optionAnalysis.reason = "COMPLETED-CANDLE RETEST CONFIRMED";
    paperTrading.onScanProgress([signal], {
      stage: "EARLY TIMEFRAME SIGNAL AVAILABLE", receivedAt: now,
      complete: false, historical: false
    });
    const first = paperTrading.getSignalAudit();
    const candidateEvent = first.find(item => item.event === "VALIDATED • SIGNAL ONLY (ENTRY LOCKED)");
    assert.ok(candidateEvent, "the valid BUY CE must be recorded even while paper entries are locked");
    assert.equal(candidateEvent.index, "NIFTY");
    assert.equal(candidateEvent.optionType, "CE");
    assert.equal(candidateEvent.interval, 5);

    paperTrading.onScanProgress([signal], {
      stage: "BACKGROUND CANDLE FEEDS", receivedAt: now + 1000,
      complete: false, historical: false
    });
    assert.equal(paperTrading.getSignalAudit().filter(
      item => item.event === "VALIDATED • SIGNAL ONLY (ENTRY LOCKED)"
    ).length, 1, "repeated progress callbacks must not duplicate the same candle signal");

    const interimBlocked = {
      ...candidate("NIFTY", "PE", 5),
      status: "BEARISH BIAS",
      signalStatus: "WAIT • WAIT • 240M CONFIRMATION PENDING",
      optionAnalysis: { action: "WAIT", reason: "WAIT • 240M CONFIRMATION PENDING" }
    };
    paperTrading.onScanProgress([interimBlocked], {
      stage: "BACKGROUND CANDLE FEEDS", receivedAt: now + 1500,
      complete: false, historical: false
    });
    assert.equal(paperTrading.getSignalAudit().filter(
      item => item.event === "WAIT • SETUP BLOCKED"
    ).length, 0, "interim WAIT reasons must not be persisted as final blockers");

    const blocked = {
      ...candidate("NIFTY", "PE", 5),
      status: "BEARISH BIAS",
      signalStatus: "WAIT • OFFICIAL_CONSTITUENT_BREADTH_MISSING_STALE_OR_CONFLICTING",
      optionAnalysis: { action: "WAIT", reason: "OFFICIAL_CONSTITUENT_BREADTH_MISSING_STALE_OR_CONFLICTING" }
    };
    paperTrading.onScanProgress([blocked], {
      stage: "LAST SCAN", receivedAt: now + 2000,
      complete: true, historical: false
    });
    assert.ok(paperTrading.getSignalAudit().some(item =>
      item.event === "WAIT • SETUP BLOCKED" &&
      item.reason.includes("OFFICIAL_CONSTITUENT_BREADTH_MISSING")
    ));
  } finally {
    paperTrading.stop();
  }
});

test("all six index signals remain audited while only one paper entry may wait for a quote", async () => {
  const originalStatus = globalThis.AITradeGetExchangeMarketStatus;
  paperTrading.start({ allowNewEntries: true });
  globalThis.AITradeGetExchangeMarketStatus = exchange => ({
    exchange, open: false, marketStatus: "NORMAL_CLOSE", receivedAt: Date.now()
  });
  try {
    const signals = [
      candidate("NIFTY", "CE", 5),
      candidate("BANKNIFTY", "PE", 5),
      candidate("FINNIFTY", "CE", 5),
      candidate("MIDCPNIFTY", "PE", 5),
      candidate("SENSEX", "CE", 5),
      candidate("BANKEX", "PE", 5)
    ];
    paperTrading.onScanProgress(signals, {
      stage: "SIX INDEX SIGNALS", receivedAt: now, complete: true, historical: false
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(paperTrading.getPendingCandidates().length, 1,
      "only one global paper-entry candidate may wait for a quote");
    const audited = paperTrading.getSignalAudit().filter(item =>
      item.event === "VALIDATED • PAPER ENTRY CANDIDATE"
    );
    assert.deepEqual(audited.map(item => item.index).sort(),
      ["BANKEX", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "NIFTY", "SENSEX"].sort(),
      "all six validated signals must still be visible in the audit");
  } finally {
    paperTrading.stop();
    if (originalStatus === undefined) delete globalThis.AITradeGetExchangeMarketStatus;
    else globalThis.AITradeGetExchangeMarketStatus = originalStatus;
  }
});

test("an existing paper position blocks new entries from other indices without hiding their signal", () => {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const source = fs.readFileSync(require.resolve("../multi-index-paper-trading.js"), "utf8");
  const context = {
    localStorage: { getItem: () => null, setItem: () => {} },
    setInterval: () => 1,
    clearInterval: () => {},
    URLSearchParams,
    AITradeApiUrl: () => null
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: "multi-index-paper-trading.js" });
  const api = context.MultiIndexPaperTrading;
  assert.equal(api.importLegacy({
    index: "NIFTY", optionType: "CE", instrumentKey: "NSE_FO|NIFTY_CE",
    entryPremium: 100, targetPremium: 130, stopLossPremium: 80, lotSize: 65,
    entryTime: new Date(now).toISOString()
  }), true);
  api.start({ allowNewEntries: true });
  api.onScanProgress([candidate("BANKNIFTY", "PE", 5)], {
    stage: "SECOND INDEX SIGNAL", receivedAt: now, complete: true, historical: false
  });
  assert.equal(api.getPositions().length, 1);
  assert.equal(api.getPendingCandidates().length, 0,
    "a second index must not queue a paper entry while another position is open");
  assert.ok(api.getSignalAudit().some(item =>
    item.index === "BANKNIFTY" && item.event === "VALIDATED • PAPER ENTRY CANDIDATE"
  ), "the second index signal must remain visible");
  assert.ok(api.getSignalAudit().some(item =>
    item.index === "BANKNIFTY" && item.event === "PAPER ENTRY SKIPPED • ONE POSITION LIMIT"
  ), "the blocked paper entry must be explained in the audit");
  api.stop();
});

test("fresh quote validation rejects stale and future snapshots", () => {
  assert.equal(isFreshQuote(quote("NIFTY"), now), true);
  assert.equal(isFreshQuote(quote("NIFTY", "CE", {
    timestamp: new Date(now - 16000).toISOString()
  }), now), false);
  assert.equal(isFreshQuote(quote("NIFTY", "CE", {
    timestamp: new Date(now + 60000).toISOString()
  }), now), false);
});

test("expired quote wait does not permanently consume a still-valid candle candidate", async () => {
  const originalStatus = globalThis.AITradeGetExchangeMarketStatus;
  paperTrading.start({ allowNewEntries: true });
  globalThis.AITradeGetExchangeMarketStatus = exchange => ({
    exchange, open: false, marketStatus: "NORMAL_CLOSE", receivedAt: Date.now()
  });
  try {
    const signal = candidate("NIFTY", "CE", 5);
    paperTrading.onScanProgress([signal], {
      stage: "EARLY TIMEFRAME SIGNAL AVAILABLE", receivedAt: now,
      complete: false, historical: false
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(paperTrading.getPendingCandidates().length, 1);

    assert.equal(paperTrading.expirePendingCandidates(Date.now() + 45001), 1);
    assert.equal(paperTrading.getPendingCandidates().length, 0);
    assert.ok(paperTrading.getSignalAudit().some(item =>
      item.event === "ENTRY EXPIRED • QUOTE NOT RECEIVED"
    ));

    // A temporary quote failure is not the same as a completed/consumed entry.
    paperTrading.onScanProgress([signal], {
      stage: "EARLY TIMEFRAME SIGNAL AVAILABLE", receivedAt: now + 50000,
      complete: false, historical: false
    });
    assert.equal(paperTrading.getPendingCandidates().length, 1,
      "the same candle may be retried while its quote/risk validity still passes");
  } finally {
    paperTrading.stop();
    if (originalStatus === undefined) delete globalThis.AITradeGetExchangeMarketStatus;
    else globalThis.AITradeGetExchangeMarketStatus = originalStatus;
  }
});

test("six indices can each create their own independent CE or PE paper position", () => {
  for (const [index, type] of [
    ["NIFTY", "CE"], ["BANKNIFTY", "PE"], ["FINNIFTY", "CE"],
    ["MIDCPNIFTY", "PE"], ["SENSEX", "CE"], ["BANKEX", "PE"]
  ]) {
    const result = buildPosition(candidate(index, type), quote(index, type),
      { price: 25755, receivedAt: now }, now);
    assert.equal(result.available, true, index + ": " + result.reason);
    assert.equal(result.position.index, index);
    assert.equal(result.position.optionType, type);
    assert.equal(result.position.entryPremium, 100);
    assert.equal(result.position.stopLossPremium, 80);
    assert.equal(result.position.targetPremium, type === "CE" ? 152.5 : 158.03);
    assert.ok(result.position.premiumRewardRisk >= 1.5);
    assert.equal(result.position.targetMethod, "DELTA_GAMMA_UNDERLYING_STRUCTURE");
    assert.equal(result.position.lotSize, 65);
  }
});

test("entry is fail-closed when index, side, selected contract, live bid/ask, lot size or price risk do not agree", () => {
  const base = candidate("NIFTY");
  assert.equal(buildPosition({ ...base, signalStatus: "WAIT" }, quote("NIFTY"),
    { price: 25755, receivedAt: now }, now).available, false);
  assert.equal(buildPosition(base, quote("BANKNIFTY"),
    { price: 25755, receivedAt: now }, now).available, false);
  assert.equal(buildPosition(base, quote("NIFTY", "CE", { bidQty: 0 }),
    { price: 25755, receivedAt: now }, now).available, false);
  assert.equal(buildPosition(base, quote("NIFTY", "CE", { askPrice: 110, bidPrice: 100 }),
    { price: 25755, receivedAt: now }, now).available, false);
  const noLot = candidate("NIFTY"); noLot.optionAnalysis.contract.lotSize = 0;
  assert.equal(buildPosition(noLot, quote("NIFTY"),
    { price: 25755, receivedAt: now }, now).available, false);
  assert.equal(buildPosition(base, quote("NIFTY"),
    { price: 26000, receivedAt: now }, now).available, false);
  assert.equal(buildPosition(base, quote("NIFTY"),
    { price: 25755, receivedAt: now - 20000 }, now).transient, true);
});

test("paper entry rejects missing, stale or spot-mismatched Greeks instead of using a fixed target", () => {
  const base = candidate("NIFTY");
  const missing = candidate("NIFTY");
  delete missing.optionAnalysis.contract.delta;
  delete missing.optionAnalysis.contract.gamma;
  assert.equal(buildPosition(missing, quote("NIFTY"),
    { price: 25755, receivedAt: now }, now).available, false);

  const stale = candidate("NIFTY");
  stale.optionAnalysis.contract.greeksReceivedAt = new Date(now - 180000).toISOString();
  const staleResult = buildPosition(stale, quote("NIFTY"),
    { price: 25755, receivedAt: now }, now);
  assert.equal(staleResult.available, false);
  assert.equal(staleResult.transient, true);
  assert.equal(staleResult.reason, "OPTION_GREEKS_STALE_OR_UNVERIFIED");

  const mismatched = candidate("NIFTY");
  mismatched.optionAnalysis.contract.greeksSpot = 25600;
  const mismatchResult = buildPosition(mismatched, quote("NIFTY"),
    { price: 25755, receivedAt: now }, now);
  assert.equal(mismatchResult.available, false);
  assert.equal(mismatchResult.transient, true);
  assert.equal(mismatchResult.reason, "OPTION_GREEKS_SPOT_REFERENCE_STALE");
  assert.equal(buildPosition(base, quote("NIFTY"),
    { price: 25755, receivedAt: now }, now).available, true);
});

test("candidate must have complete-candle risk plan within one-percent risk and at least 1.5R", () => {
  const tooRisky = candidate("NIFTY");
  tooRisky.optionAnalysis.underlyingPlan.riskPct = 1.01;
  assert.equal(buildPosition(tooRisky, quote("NIFTY"),
    { price: 25755, receivedAt: now }, now).available, false);
  const poorReward = candidate("NIFTY");
  poorReward.optionAnalysis.underlyingPlan.rewardRisk = 1.49;
  assert.equal(buildPosition(poorReward, quote("NIFTY"),
    { price: 25755, receivedAt: now }, now).available, false);
});

test("RSI divergence requires a second swing formed after entry and rejects stale pivots", () => {
  const { detectConfirmedRsiDivergence } = require("../multi-index-paper-trading.js");
  const start = Date.parse("2026-12-24T03:45:00.000Z");
  const bars = Array.from({ length: 30 }, (_, i) => {
    const base = 100 + Math.sin(i / 2) * 2;
    return {
      timestamp: new Date(start + i * 15 * 60000).toISOString(),
      open: base, high: base + 1, low: base - 1, close: base
    };
  });
  // No divergence should be accepted when all confirmed swing points predate entry.
  const entryAfterAll = Date.parse(bars[20].timestamp) + 1;
  assert.equal(detectConfirmedRsiDivergence(bars, entryAfterAll), null);
  // Old divergence pivots are not allowed to linger and trigger much later.
  assert.equal(detectConfirmedRsiDivergence(bars, Date.parse(bars[27].timestamp)), null);
});

test("five-minute pullbacks alone do not trigger Early Exit without RSI divergence and completed 15-minute reversal", () => {
  const position={side:"BULLISH",underlyingEntry:100,underlyingStopLoss:90,underlyingTarget:115,adverseBars:0,
    entryTime:new Date(now-60*60000).toISOString(),lastUnderlyingCandleAt:new Date(now-10*60000).toISOString()};
  const bars=Array.from({length:60},(_,i)=>{const close=100-i*.08;return{
    timestamp:new Date(now-(60-i)*5*60000).toISOString(),open:close+.2,high:close+.5,low:close-.5,close};});
  const row={index:"NIFTY",interval:5,candles:bars};
  const futures={status:"FUTURES VWAP READY",receivedAt:new Date(now).toISOString(),
    vwapByCandle:bars.map(bar=>({timestamp:bar.timestamp,vwap:100}))};
  assert.equal(updateUnderlyingState(position,row,now,futures),false);
  assert.equal(position.pendingExitReason,undefined);
});

test("underlying exit ignores a five-minute candle that began before paper entry", () => {
  const entryTime = new Date(now - 2 * 60000).toISOString();
  const priorCandleAt = new Date(now - 10 * 60000).toISOString();
  const overlapping = {
    timestamp: new Date(now - 5 * 60000).toISOString(),
    open: 25810, high: 25830, low: 25790, close: 25825
  };
  const nextFullCandle = {
    timestamp: new Date(now).toISOString(),
    open: 25810, high: 25830, low: 25790, close: 25825
  };
  const position = {
    side: "BEARISH", underlyingEntry: 25750, underlyingStopLoss: 25820,
    underlyingTarget: 25645, adverseBars: 0, entryTime,
    lastUnderlyingCandleAt: priorCandleAt
  };

  const partialWindow = updateUnderlyingState(position, { candles: [overlapping] }, now);
  assert.equal(partialWindow, false,
    "a completed candle that started before entry must not trigger an underlying stop");
  assert.equal(position.lastUnderlyingCandleAt, priorCandleAt,
    "the pre-entry candle must not be recorded as evaluated");

  const fullWindow = updateUnderlyingState(
    position, { candles: [overlapping, nextFullCandle] }, now + 5 * 60000
  );
  assert.equal(fullWindow, true,
    "a full five-minute candle that starts after entry may trigger the underlying stop");
  assert.equal(position.pendingExitReason, "UNDERLYING_STOP_LOSS");
  assert.equal(position.lastUnderlyingCandleAt, nextFullCandle.timestamp);
});

test("completed order status keeps Target, SL and Early Exit as separate reasons", () => {
  assert.equal(completedStatus({ reason: "TARGET", points: 34.6 }), "TARGET HIT");
  assert.equal(completedStatus({ reason: "UNDERLYING_TARGET", points: 3.9 }), "TARGET HIT");
  assert.equal(completedStatus({ reason: "STOP_LOSS", points: -23.5 }), "SL HIT");
  assert.equal(completedStatus({ reason: "UNDERLYING_STOP_LOSS", points: 3.9 }), "EARLY EXIT • PROFIT");
  assert.equal(completedStatus({ reason: "UNDERLYING_STOP_LOSS", points: -3.9 }), "EARLY EXIT • LOSS");
  assert.equal(completedStatus({ reason: "EARLY_EXIT", points: 3.9 }), "EARLY EXIT • PROFIT");
  assert.equal(completedStatus({ reason: "EARLY_EXIT", points: -3.9 }), "EARLY EXIT • LOSS");
  assert.equal(completedStatus({ reason: "EARLY_EXIT", points: 0 }), "EARLY EXIT");
});

test("delayed scanner refresh replays every unseen completed bar and cannot skip an earlier stop", () => {
  const position = {
    side: "BULLISH", underlyingEntry: 100, underlyingStopLoss: 90,
    underlyingTarget: 115, adverseBars: 0,
    entryTime: new Date(now - 60 * 60000).toISOString(),
    lastUnderlyingCandleAt: new Date(now - 15 * 60000).toISOString()
  };
  const bars = Array.from({ length: 60 }, (_, i) => {
    const close = 100 + i * 0.01;
    return {
      timestamp: new Date(now - (60 - i) * 5 * 60000).toISOString(),
      open: close, high: close + 0.5, low: close - 0.5, close
    };
  });
  const firstUnseen = bars.at(-2);
  firstUnseen.low = 89;
  const latest = bars.at(-1);
  latest.open = 100; latest.high = 101; latest.low = 99; latest.close = 100.5;
  const exited = updateUnderlyingState(position, { candles: bars }, now);
  assert.equal(exited, true);
  assert.equal(position.pendingExitReason, "UNDERLYING_STOP_LOSS");
  assert.equal(position.lastUnderlyingCandleAt, firstUnseen.timestamp);
});


test("an in-flight premium quote cannot close a position after switching to Demo", async () => {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const source = fs.readFileSync(require.resolve("../multi-index-paper-trading.js"), "utf8");
  const instrumentKey = "NSE_FO|NIFTY_CE";
  const sessionDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
  }).format(new Date());
  const savedPosition = {
    index: "NIFTY", side: "BULLISH", optionType: "CE", interval: 5,
    instrumentKey, symbol: "NIFTY CE", expiry: "2026-12-24", lotSize: 50,
    entryPremium: 100, targetPremium: 130, stopLossPremium: 80,
    entryTime: new Date().toISOString(), sessionDate,
    lastBid: 99, lastAsk: 100, lastLtp: 100, status: "PAPER MONITORING"
  };
  const store = new Map([[
    "ai-trade-by-darshan-multi-index-paper-v1",
    JSON.stringify({ positions: [savedPosition], history: [], lastEntryByIndex: {} })
  ]]);
  let resolveQuote;
  let quoteRequestStarted = false;
  const context = {
    localStorage: {
      getItem: key => store.get(key) || null,
      setItem: (key, value) => store.set(key, value)
    },
    URLSearchParams,
    setInterval: () => 1,
    clearInterval: () => {},
    AITradeGetExchangeMarketStatus: exchange => ({
      exchange, open: true, receivedAt: Date.now()
    }),
    AITradeApiUrl: path => "https://worker.example/" + String(path).replace(/^\/+/, ""),
    MarketMath: {
      evaluateOptionPremiumExit: () => ({ action: "EXIT", reason: "STOP_LOSS" }),
      calculateOptionLotPnl: () => ({ available: true, grossPnl: -1500 })
    },
    fetch: () => {
      quoteRequestStarted = true;
      return new Promise(resolve => { resolveQuote = resolve; });
    }
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: "multi-index-paper-trading.js" });
  const api = context.MultiIndexPaperTrading;
  api.start();

  for (let attempt = 0; attempt < 20 && !quoteRequestStarted; attempt++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(quoteRequestStarted, true, "paper monitor should request a live option quote");

  api.stop();
  const timestamp = new Date().toISOString();
  resolveQuote({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({
      ok: true, provider: "UPSTOX", receivedAt: timestamp,
      quotes: {
        [instrumentKey]: {
          instrumentKey, index: "NIFTY", optionType: "CE",
          expiry: "2026-12-24", lotSize: 50,
          timestamp, lastPrice: 70, bidPrice: 70, askPrice: 71,
          bidQty: 10, askQty: 10, volume: 1000, oi: 5000
        }
      }
    })
  });
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise(resolve => setImmediate(resolve));
  }

  assert.equal(api.getHistory().length, 0, "stale pre-Demo quote must not create an exit");
  assert.ok(api.getPosition("NIFTY"), "open position must remain saved");
  assert.match(api.getPosition("NIFTY").status, /PAUSED/);
});


test("market-status lookup has no cross-scope lifecycle variable and quote responses recheck lifecycle", () => {
  const fs = require("node:fs");
  const source = fs.readFileSync(require.resolve("../multi-index-paper-trading.js"), "utf8");
  const start = source.indexOf("async function getExchangeMarketStatus");
  const end = source.indexOf("async function refreshQuotes", start);
  const statusBody = source.slice(start, end);
  assert.equal(statusBody.includes("requestLifecycle"), false);
  const refreshStart = source.indexOf("async function refreshQuotes");
  const refreshEnd = source.indexOf("function onScanProgress", refreshStart);
  const refreshBody = source.slice(refreshStart, refreshEnd);
  assert.ok(refreshBody.includes("if (!started || requestLifecycle !== lifecycleVersion) return;"));
  const quoteFetchAt = refreshBody.indexOf("await root.fetch(endpoint, liveFetchOptions(15000))");
  const quoteLifecycleGuardAt = refreshBody.indexOf(
    "if (!started || requestLifecycle !== lifecycleVersion) return;", quoteFetchAt
  );
  assert.ok(quoteFetchAt >= 0 && quoteLifecycleGuardAt > quoteFetchAt);
});


test("paper wallet starts at ₹100,000 and reserves one-lot capital while reflecting realized and unrealized P&L", () => {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const source = fs.readFileSync(require.resolve("../multi-index-paper-trading.js"), "utf8");
  const store = new Map([[
    "ai-trade-by-darshan-multi-index-paper-v1",
    JSON.stringify({
      positions: [{
        index: "NIFTY", instrumentKey: "NSE_FO|NIFTY_CE",
        entryPremium: 100, targetPremium: 130, stopLossPremium: 80,
        lotSize: 50, lastBid: 110, lastAsk: 111, lastLtp: 110, lastQuoteAt: new Date().toISOString(),
        optionType: "CE", expiry: "2026-12-24"
      }],
      history: [{
        index: "BANKNIFTY", entryPremium: 100, exitPremium: 110,
        lotSize: 50, grossPnl: 500, exitTime: new Date().toISOString()
      }],
      lastEntryByIndex: {}
    })
  ]]);
  const context = {
    localStorage: {
      getItem: key => store.get(key) || null,
      setItem: (key, value) => store.set(key, value)
    },
    setInterval: () => 1,
    clearInterval: () => {},
    MarketMath: { calculateOptionLotPnl: () => ({ available: true, grossPnl: 500 }) }
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: "multi-index-paper-trading.js" });
  const wallet = context.MultiIndexPaperTrading.getWalletSnapshot();
  assert.equal(wallet.initialBalance, 100000);
  assert.equal(wallet.realizedPnl, 500);
  assert.equal(wallet.investedAmount, 5000);
  assert.equal(wallet.unrealizedPnl, 500);
  assert.equal(wallet.availableBalance, 95500);
  assert.equal(wallet.currentBalance, 101000);
});


test("paper tables and wallet skip DOM work while their dashboard views are hidden", () => {
  const fs = require("node:fs");
  const source = fs.readFileSync("multi-index-paper-trading.js", "utf8");
  assert.match(source, /function isElementVisible\(node\)/);
  assert.match(source, /if \(!openVisible && !historyVisible\) return/);
  assert.match(source, /walletFields\.some\(isElementVisible\)/);
  assert.match(source, /isElementVisible\(node\)/);
});


test("live mode can monitor saved paper positions while new paper entries stay disabled by default", () => {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const source = fs.readFileSync(require.resolve("../multi-index-paper-trading.js"), "utf8");
  const store = new Map();
  const context = {
    localStorage: {
      getItem: key => store.get(key) || null,
      setItem: (key, value) => store.set(key, value)
    },
    setInterval: () => 1,
    clearInterval: () => {},
    URLSearchParams,
    AITradeApiUrl: () => null
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: "multi-index-paper-trading.js" });
  const api = context.MultiIndexPaperTrading;
  api.start();
  assert.equal(api.isEnabled(), true);
  assert.equal(api.isEntryEnabled(), false);
  api.stop();
  api.start({ allowNewEntries: true });
  assert.equal(api.isEntryEnabled(), true);
  api.stop();
  assert.equal(api.isEntryEnabled(), false);
});


test("paper exit receives only fresh matching-candle nearest-futures VWAP", () => {
  const originalEvaluate = marketMath.evaluatePaperExit;
  const observed = [];
  marketMath.evaluatePaperExit = (_position, _candle, indicators, options) => {
    observed.push({ vwap: indicators.vwap, requireFreshVwap: options?.requireFreshVwap === true });
    return { action: "HOLD", reason: null, adverseBars: 0 };
  };
  try {
    const candleStamp = now - 10 * 60000;
    const candleAt = new Date(candleStamp).toISOString();
    const row = {
      index: "NIFTY", interval: 5,
      candles: [{
        timestamp: candleAt, open: 100, high: 102, low: 99, close: 101
      }]
    };
    const makePosition = () => ({
      index: "NIFTY", side: "BEARISH", entry: 100,
      underlyingEntry: 100, underlyingTarget: 90, underlyingStopLoss: 110,
      entryTime: candleAt,
      lastUnderlyingCandleAt: new Date(candleStamp - 5 * 60000).toISOString(),
      adverseBars: 0
    });
    const fresh = {
      status: "FUTURES VWAP READY",
      receivedAt: new Date(now).toISOString(),
      vwapByCandle: [{ timestamp: candleAt, vwap: 100.5 }]
    };
    updateUnderlyingState(makePosition(), row, now, fresh);
    assert.equal(observed[0].vwap, 100.5,
      "a fresh VWAP for the exact same completed futures candle must reach the exit evaluator");
    assert.equal(observed[0].requireFreshVwap, true,
      "the paper monitor must require VWAP before confirming a reversal");

    const stale = {
      ...fresh,
      receivedAt: new Date(now - 180000).toISOString()
    };
    updateUnderlyingState(makePosition(), row, now, stale);
    assert.equal(observed[1].vwap, undefined,
      "a stale futures snapshot must not contribute a VWAP reversal vote");

    const mismatched = {
      ...fresh,
      vwapByCandle: [{ timestamp: new Date(candleStamp - 5 * 60000).toISOString(), vwap: 100.5 }]
    };
    updateUnderlyingState(makePosition(), row, now, mismatched);
    assert.equal(observed[2].vwap, undefined,
      "VWAP from a different candle must not be applied to the spot candle");
  } finally {
    marketMath.evaluatePaperExit = originalEvaluate;
  }
});


test("open position card values use a fresh executable bid and one-lot P&L", () => {
  const display = paperTrading.getOpenPositionDisplay({
    index: "NIFTY", entryPremium: 100, lotSize: 65,
    lastBid: 104, lastLtp: 104.25,
    lastQuoteAt: new Date(now).toISOString()
  }, now);
  assert.equal(display.index, "NIFTY");
  assert.equal(display.entryPremium, 100);
  assert.equal(display.lotSize, 65);
  assert.equal(display.ltp, 104.25);
  assert.equal(display.grossPnl, 260);
  assert.equal(display.changePercent, 4);
  assert.equal(display.quoteFresh, true);

  const stale = paperTrading.getOpenPositionDisplay({
    index: "NIFTY", entryPremium: 100, lotSize: 65,
    lastBid: 104, lastLtp: 104.25,
    lastQuoteAt: new Date(now - 10 * 60 * 1000).toISOString()
  }, now);
  assert.equal(stale.grossPnl, null);
  assert.equal(stale.ltp, null);
  assert.equal(stale.quoteFresh, false);
});

test("manual paper exit is classified separately from automatic stop and target exits", () => {
  assert.equal(paperTrading.completedStatus({ reason: "MANUAL_EXIT" }), "MANUAL EXIT");
});

test("accuracy summary calculates profitable, losing and break-even shares from all closed trades", () => {
  const summary = paperTrading.getAccuracySummary([
    { entryPremium: 105.25, exitPremium: 108.00, lotSize: 50, grossPnl: null },
    { entryPremium: 117.65, exitPremium: 110.80, lotSize: 50, grossPnl: null },
    { entryPremium: 121.15, exitPremium: 114.00, lotSize: 50, grossPnl: null },
    { entryPremium: 117.40, exitPremium: 121.30, lotSize: 50, grossPnl: null },
    { entryPremium: 100.00, exitPremium: 100.00, lotSize: 50, grossPnl: 0 },
    { entryPremium: 100.00, exitPremium: null, lotSize: 50 }
  ]);
  assert.deepEqual(summary, {
    totalClosedSignals: 5,
    profitableTrades: 2,
    losingTrades: 2,
    breakEvenTrades: 1,
    profitPercent: 40,
    lossPercent: 40,
    breakEvenPercent: 20,
    overallAccuracyPercent: 50
  });
});

test("overall accuracy summary aggregates closed trades across all six indices", () => {
  const trades = [
    { index: "NIFTY", entryPremium: 100, exitPremium: 110 },
    { index: "BANKNIFTY", entryPremium: 100, exitPremium: 90 },
    { index: "FINNIFTY", entryPremium: 100, exitPremium: 105 },
    { index: "MIDCPNIFTY", entryPremium: 100, exitPremium: 100 },
    { index: "SENSEX", entryPremium: 100, exitPremium: 95 },
    { index: "BANKEX", entryPremium: 100, exitPremium: 100 },
    { index: "NIFTY", entryPremium: 100, exitPremium: null }
  ];
  const summary = paperTrading.getAccuracySummary(trades);
  assert.equal(summary.totalClosedSignals, 6);
  assert.equal(summary.profitableTrades, 2);
  assert.equal(summary.losingTrades, 2);
  assert.equal(summary.breakEvenTrades, 2);
  assert.equal(summary.profitPercent, 33.3);
  assert.equal(summary.lossPercent, 33.3);
  assert.equal(summary.overallAccuracyPercent, 50);
});

test("accuracy summary treats break-even separately and reports no accuracy without decisive trades", () => {
  const summary = paperTrading.getAccuracySummary([
    { entryPremium: 100, exitPremium: 100, lotSize: 50 },
    { entryPremium: 150, exitPremium: 150.004, lotSize: 50 }
  ]);
  assert.equal(summary.totalClosedSignals, 2);
  assert.equal(summary.profitPercent, 0);
  assert.equal(summary.lossPercent, 0);
  assert.equal(summary.breakEvenPercent, 100);
  assert.equal(summary.overallAccuracyPercent, null);
});


test("NIFTY performance summary filters the six-index journal and calculates its own closed-trade metrics", () => {
  const summary = paperTrading.getIndexPerformanceSummary("nifty", [
    { index: "NIFTY", entryPremium: 100, exitPremium: 105 },
    { index: "NIFTY", entryPremium: 110, exitPremium: 100 },
    { index: "NIFTY", entryPremium: 90, exitPremium: 90 },
    { index: "BANKNIFTY", entryPremium: 100, exitPremium: 130 },
    { index: "NIFTY", entryPremium: 100, exitPremium: null }
  ]);

  assert.deepEqual(summary, {
    index: "NIFTY",
    totalClosedTrades: 3,
    wins: 1,
    losses: 1,
    breakEvenTrades: 1,
    profitPercent: 33.3,
    lossPercent: 33.3,
    overallAccuracyPercent: 50,
    netPoints: -5
  });
  assert.equal(paperTrading.getIndexPerformanceSummary("UNKNOWN", []), null);
});


test("per-index performance exposes all six independently-filtered index summaries", () => {
  const trades = [
    { index: "NIFTY", entryPremium: 100, exitPremium: 110 },
    { index: "BANKNIFTY", entryPremium: 100, exitPremium: 90 },
    { index: "FINNIFTY", entryPremium: 100, exitPremium: 100 },
    { index: "MIDCPNIFTY", entryPremium: 100, exitPremium: 120 },
    { index: "SENSEX", entryPremium: 100, exitPremium: 95 },
    { index: "BANKEX", entryPremium: 100, exitPremium: 105 }
  ];
  const indexes = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"];
  const summaries = indexes.map(index => paperTrading.getIndexPerformanceSummary(index, trades));

  assert.deepEqual(summaries.map(item => item.index), indexes);
  assert.deepEqual(summaries.map(item => item.totalClosedTrades), [1, 1, 1, 1, 1, 1]);
  assert.deepEqual(summaries.map(item => item.profitPercent), [100, 0, 0, 100, 0, 100]);
  assert.deepEqual(summaries.map(item => item.lossPercent), [0, 100, 0, 0, 100, 0]);
  assert.deepEqual(summaries.map(item => item.overallAccuracyPercent), [100, 0, null, 100, 0, 100]);
});
