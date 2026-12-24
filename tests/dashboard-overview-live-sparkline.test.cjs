"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync("dashboard-layout.js", "utf8");
const script = fs.readFileSync("script.js", "utf8");

function loadDailySparklineHelpers() {
  const start = source.indexOf("function getDailyChangeTone(");
  const end = source.indexOf("function getScannerRows(", start);
  assert.ok(start >= 0 && end > start, "daily-change sparkline helpers must exist");
  const context = {};
  vm.runInNewContext(source.slice(start, end), context);
  return context;
}

function loadSparklineHistory() {
  const start = source.indexOf("function dashboardLiveSparklineCandles(");
  const end = source.indexOf("function freshIndexQuote(", start);
  assert.ok(start >= 0 && end > start, "live sparkline history helper must exist");
  const context = { dashboardLiveSparklineHistory: new Map() };
  vm.runInNewContext(source.slice(start, end), context);
  return context;
}

test("Market Overview chart symbols use each index's verified daily change, not candle direction", () => {
  const { getDailyChangeTone, makeSparkline } = loadDailySparklineHelpers();
  assert.equal(getDailyChangeTone({points: 12.34}, true), "positive");
  assert.equal(getDailyChangeTone({points: -12.34}, true), "negative");
  assert.equal(getDailyChangeTone({points: 0}, true), "neutral");
  assert.equal(getDailyChangeTone({points: 0.004}, true), "neutral",
    "a value displayed as 0.00 points is yellow");
  assert.equal(getDailyChangeTone({points: -0.004}, true), "neutral",
    "a value displayed as 0.00 points is yellow");
  assert.equal(getDailyChangeTone({points: 12.34}, false), "waiting",
    "unverified daily comparisons stay grey instead of using technical trend");

  const candlesFalling = [{close: 100}, {close: 98}];
  const green = makeSparkline(candlesFalling, "positive");
  assert.match(green, /class="dashboard-spark positive"/,
    "a falling mini-chart keeps its green daily-change colour when the index is above previous close");
  const red = makeSparkline([{close: 98}, {close: 100}], "negative");
  assert.match(red, /class="dashboard-spark negative"/);
  const yellow = makeSparkline([{close: 98}, {close: 100}], "neutral");
  assert.match(yellow, /class="dashboard-spark neutral"/);
  assert.match(source, /getDailyChangeTone\(item\.change, item\.dailyChangeReady === true && hasChange\)/,
    "each Overview card passes its own verified daily change into the sparkline tone");
});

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
  assert.equal(item.dailyChangeReady, true,
    "a fresh verified price and previous close make this index ready for the market icon");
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
  assert.equal(item.dailyChangeReady, true,
    "a verified official close also has a valid previous-close comparison");
  assert.equal(context.sessionChangeArgs[4], 23420);
  assert.equal(context.sparklineArgs[4], false,
    "an official close is not misrepresented as a live tick");
});


function loadDashboardMarketTrend() {
  const start = source.indexOf("function getDashboardMarketTrend(");
  const end = source.indexOf("function updateDashboardMarketLogo(", start);
  assert.ok(start >= 0 && end > start, "market daily-change classifier must exist");
  const context = {};
  vm.runInNewContext(source.slice(start, end), context);
  return context.getDashboardMarketTrend;
}

test("market icon stays grey until four fresh verified previous-close comparisons are ready", () => {
  const classify = loadDashboardMarketTrend();
  const insufficient = classify([
    {dailyChangeReady:true,change:{percent:0.25}},
    {dailyChangeReady:true,change:{percent:0.10}},
    {dailyChangeReady:false,change:{percent:-0.50}},
    {dailyChangeReady:false,change:{percent:-0.20}}
  ]);
  assert.equal(insufficient.tone, "waiting");
  assert.equal(insufficient.ready, 2);
  assert.equal(insufficient.label, "WAIT");
});

test("market icon is green when the average daily percentage change is positive", () => {
  const classify = loadDashboardMarketTrend();
  const result = classify([
    {dailyChangeReady:true,change:{percent:0.10}},
    {dailyChangeReady:true,change:{percent:0.20}},
    {dailyChangeReady:true,change:{percent:0.05}},
    {dailyChangeReady:true,change:{percent:-0.01}},
    {dailyChangeReady:false,change:{percent:-5}}
  ]);
  assert.equal(result.tone, "above-close");
  assert.equal(result.label, "MARKET PLUS");
  assert.ok(result.averagePercent > 0);
});

test("market icon is red when the average daily percentage change is negative", () => {
  const classify = loadDashboardMarketTrend();
  const result = classify([
    {dailyChangeReady:true,change:{percent:-0.10}},
    {dailyChangeReady:true,change:{percent:-0.20}},
    {dailyChangeReady:true,change:{percent:-0.05}},
    {dailyChangeReady:true,change:{percent:0.01}}
  ]);
  assert.equal(result.tone, "below-close");
  assert.equal(result.label, "MARKET MINUS");
  assert.ok(result.averagePercent < 0);
});

test("market icon is yellow only when the average daily percentage change is exactly zero", () => {
  const classify = loadDashboardMarketTrend();
  const result = classify([
    {dailyChangeReady:true,change:{percent:0.10}},
    {dailyChangeReady:true,change:{percent:-0.10}},
    {dailyChangeReady:true,change:{percent:0}},
    {dailyChangeReady:true,change:{percent:0}}
  ]);
  assert.equal(result.tone, "mixed");
  assert.equal(result.label, "UNCHANGED");
  assert.equal(result.averagePercent, 0);
});

test("header chart icon uses one market colour and refreshes with the six-index overview", () => {
  assert.ok(source.includes('fill="currentColor"'));
  assert.ok(source.includes('stroke="currentColor"'));
  assert.ok(source.includes("updateDashboardMarketLogo(cards);"));
});
