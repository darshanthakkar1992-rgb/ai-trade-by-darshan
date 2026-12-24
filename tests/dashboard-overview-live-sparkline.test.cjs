"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync("dashboard-layout.js", "utf8");
const script = fs.readFileSync("script.js", "utf8");

function loadSparklineHistory() {
  const start = source.indexOf("function dashboardLiveSparklineCandles(");
  const end = source.indexOf("function freshIndexQuote(", start);
  assert.ok(start >= 0 && end > start, "live sparkline history helper must exist");
  const context = { dashboardLiveSparklineHistory: new Map() };
  vm.runInNewContext(source.slice(start, end), context);
  return context;
}

test("live Overview sparklines accumulate distinct validated ticks even without candle history", () => {
  const context = loadSparklineHistory();
  const first = context.dashboardLiveSparklineCandles("NIFTY", [], 23500, 1000, true);
  const duplicate = context.dashboardLiveSparklineCandles("NIFTY", [], 23500, 1000, true);
  const second = context.dashboardLiveSparklineCandles("NIFTY", [], 23508, 2000, true);
  assert.equal(first.length, 1);
  assert.equal(duplicate.length, 1, "the same quote timestamp is not duplicated");
  assert.equal(second.length, 2, "a later quote creates a moving line without candle readiness");
  assert.equal(Number(second[1].close), 23508);
});

test("Overview sparkline history is isolated per index and capped at 14 points", () => {
  const context = loadSparklineHistory();
  for (let i = 1; i <= 20; i++) {
    context.dashboardLiveSparklineCandles("NIFTY", [], 23500 + i, i * 1000, true);
  }
  const nifty = context.dashboardLiveSparklineCandles("NIFTY", [], 23521, 21000, true);
  const bank = context.dashboardLiveSparklineCandles("BANKNIFTY", [], 51000, 1000, true);
  assert.equal(nifty.length, 14);
  assert.equal(bank.length, 1);
});

test("official close and historical snapshots do not append false live ticks", () => {
  const context = loadSparklineHistory();
  const initial = context.dashboardLiveSparklineCandles("NIFTY", [{close: 23450},{close: 23460}], 23470, 1000, false);
  const unchanged = context.dashboardLiveSparklineCandles("NIFTY", [{close: 23450},{close: 23460}], 23470, 2000, false);
  assert.equal(initial.length, 2);
  assert.equal(unchanged.length, 2);
});

test("REST quote batches and WebSocket tick batches directly refresh the Overview", () => {
  assert.ok(script.includes("window.AITradeRefreshDashboardOverview?.();"));
  assert.ok(source.includes("window.AITradeRefreshDashboardOverview = renderDashboardCards;"));
  assert.ok(source.includes('window.addEventListener("ai-trade-index-quotes-updated", () => {'));
});


function loadOverviewIndexData(snapshot, scannerMode, officialClose = null) {
  const start = source.indexOf("function getIndexData(");
  const end = source.indexOf("function renderDashboardCards()", start);
  assert.ok(start >= 0 && end > start, "Overview index data function must exist");
  const context = {
    window: {
      AITradeGetIndexDisplaySnapshot: () => snapshot,
      AITradeGetOfficialIndexClose: () => officialClose,
      AITradeGetIndexExchangeMarketStatus: () => ({
        open: snapshot?.marketStatus === "NORMAL_CLOSE" ? false : true,
        status: snapshot?.marketStatus || "NORMAL_OPEN"
      })
    },
    scannerRowIsFresh: () => false,
    dashboardLiveSparklineCandles: (...args) => {
      context.sparklineArgs = args;
      return [];
    },
    sessionChange: (...args) => {
      context.sessionChangeArgs = args;
      return { points: 1, percent: 0.01 };
    }
  };
  vm.runInNewContext(source.slice(start, end), context);
  const now = Date.now();
  return {
    item: context.getIndexData("NIFTY", [], scannerMode, now),
    context,
    now
  };
}

test("Overview uses the same fresh live price as the chart even when scanner mode is historical", () => {
  const snapshot = {
    price: 23512.5,
    previousClose: 23480,
    receivedAt: Date.now(),
    source: "UPSTOX_LIVE_INDEX_QUOTE",
    priceLabel: "LIVE PRICE",
    marketStatus: "NORMAL_OPEN"
  };
  const { item, context } = loadOverviewIndexData(snapshot, "historical");

  assert.equal(item.price, 23512.5);
  assert.equal(item.priceLabel, "LIVE PRICE");
  assert.equal(context.sessionChangeArgs[4], 23480,
    "daily change uses the exact previous close shared with the chart");
  assert.equal(context.sessionChangeArgs[3], true,
    "live price mode is retained for the shared live quote");
  assert.equal(context.sparklineArgs[4], true,
    "the Overview sparkline consumes each validated live quote tick");
});

test("Overview displays the official close consistently when the exchange is closed", () => {
  const snapshot = {
    price: 23495,
    previousClose: 23420,
    receivedAt: Date.now(),
    source: "UPSTOX_OFFICIAL_DAILY_CLOSE",
    priceLabel: "OFFICIAL CLOSE",
    marketStatus: "NORMAL_CLOSE"
  };
  const { item, context } = loadOverviewIndexData(snapshot, "historical");

  assert.equal(item.price, 23495);
  assert.equal(item.priceLabel, "OFFICIAL CLOSE");
  assert.equal(context.sessionChangeArgs[4], 23420);
  assert.equal(context.sparklineArgs[4], false,
    "an official close is not misrepresented as a live tick");
});


function loadDashboardMarketTrend() {
  const start = source.indexOf("function getDashboardMarketTrend(");
  const end = source.indexOf("function updateDashboardMarketLogo(", start);
  assert.ok(start >= 0 && end > start, "market trend classifier must exist");
  const context = {};
  vm.runInNewContext(source.slice(start, end), context);
  return context.getDashboardMarketTrend;
}

test("market icon remains neutral until four fresh live index trends are ready", () => {
  const classify = loadDashboardMarketTrend();
  const insufficient = classify([
    {state:"LIVE SCAN",trend:"BULLISH"},
    {state:"LIVE SCAN",trend:"BULLISH"},
    {state:"WAITING",trend:"BEARISH"},
    {state:"HISTORICAL",trend:"BEARISH"}
  ]);
  assert.equal(insufficient.tone, "waiting");
  assert.equal(insufficient.ready, 2);
  assert.equal(insufficient.label, "WAIT");
});

test("market icon turns green or red only on decisive fresh index alignment", () => {
  const classify = loadDashboardMarketTrend();
  const bullish = classify([
    {state:"LIVE SCAN",trend:"BULLISH"},
    {state:"LIVE SCAN",trend:"BULLISH"},
    {state:"LIVE SCAN",trend:"BULLISH"},
    {state:"LIVE SCAN",trend:"BEARISH"},
    {state:"WAITING",trend:"BULLISH"},
    {state:"HISTORICAL",trend:"BULLISH"}
  ]);
  const bearish = classify([
    {state:"LIVE SCAN",trend:"BEARISH"},
    {state:"LIVE SCAN",trend:"BEARISH"},
    {state:"LIVE SCAN",trend:"BEARISH"},
    {state:"LIVE SCAN",trend:"BULLISH"}
  ]);
  assert.equal(bullish.tone, "bullish");
  assert.equal(bullish.label, "BULLISH");
  assert.equal(bearish.tone, "bearish");
  assert.equal(bearish.label, "BEARISH");
});

test("market icon is yellow for sideways or mixed live index trends", () => {
  const classify = loadDashboardMarketTrend();
  const mixed = classify([
    {state:"LIVE SCAN",trend:"BULLISH"},
    {state:"LIVE SCAN",trend:"BULLISH"},
    {state:"LIVE SCAN",trend:"BEARISH"},
    {state:"LIVE SCAN",trend:"BEARISH"}
  ]);
  const sideways = classify([
    {state:"LIVE SCAN",trend:"SIDEWAYS"},
    {state:"LIVE SCAN",trend:"SIDEWAYS"},
    {state:"LIVE SCAN",trend:"SIDEWAYS"},
    {state:"LIVE SCAN",trend:"SIDEWAYS"}
  ]);
  assert.equal(mixed.tone, "mixed");
  assert.equal(sideways.tone, "mixed");
});

test("header chart icon uses one market colour and refreshes with the six-index overview", () => {
  assert.ok(source.includes('fill="currentColor"'));
  assert.ok(source.includes('stroke="currentColor"'));
  assert.ok(source.includes("updateDashboardMarketLogo(cards);"));
});
