"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const script = fs.readFileSync("script.js", "utf8");
const publicScript = fs.readFileSync("cloudflare/public/script.js", "utf8");
const layout = fs.readFileSync("dashboard-layout.js", "utf8");
const publicLayout = fs.readFileSync("cloudflare/public/dashboard-layout.js", "utf8");

function createDisplaySelector({ market, live, official }) {
  const start = script.indexOf("window.AITradeGetIndexDisplaySnapshot =");
  const end = script.indexOf("\n};", start);
  assert.ok(start >= 0 && end > start, "shared display snapshot selector must exist");
  const source = script.slice(start, end + 3);
  const window = {
    AITradeGetIndexExchangeMarketStatus: () => market,
    AITradeGetIndexPrice: () => live,
    AITradeGetOfficialIndexClose: () => official
  };
  vm.runInNewContext(source, { window });
  return window.AITradeGetIndexDisplaySnapshot;
}

test("chart, overview and Worker public assets stay byte-for-byte mirrored", () => {
  assert.equal(script, publicScript, "Worker-bundled and root dashboard scripts must stay identical");
  assert.equal(layout, publicLayout, "Worker-bundled and root dashboard layouts must stay identical");
});

test("one exchange-status-aware snapshot selects fresh live quote while market is open", () => {
  const selector = createDisplaySelector({
    market: { open: true, status: "NORMAL_OPEN" },
    live: { price: 26123.45, previousClose: 26000, receivedAt: 985000 },
    official: { price: 25900, previousClose: 25800 }
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(selector("NIFTY", 1000000))),
    {
      price: 26123.45, previousClose: 26000, receivedAt: 985000,
      source: "UPSTOX_LIVE_INDEX_QUOTE", priceLabel: "LIVE PRICE", marketStatus: "NORMAL_OPEN"
    }
  );
});

test("quote older than 15 seconds is not presented as live on either surface", () => {
  const selector = createDisplaySelector({
    market: { open: true, status: "NORMAL_OPEN" },
    live: { price: 26123.45, previousClose: 26000, receivedAt: 984999 },
    official: null
  });
  const snapshot = selector("NIFTY", 1000000);
  assert.equal(snapshot.price, null);
  assert.equal(snapshot.priceLabel, "WAITING FOR FRESH LIVE QUOTE");
});

test("market close takes priority over a still-recent WebSocket tick", () => {
  const selector = createDisplaySelector({
    market: { open: false, status: "NORMAL_CLOSE" },
    live: { price: 26123.45, previousClose: 26000, receivedAt: 999000 },
    official: {
      price: 26050, previousClose: 25800, sessionDate: "2026-12-23",
      source: "UPSTOX_OFFICIAL_DAILY_OHLC", receivedAt: 1000000
    }
  });
  const snapshot = selector("NIFTY", 1000000);
  assert.equal(snapshot.price, 26050);
  assert.equal(snapshot.previousClose, 25800);
  assert.equal(snapshot.priceLabel, "OFFICIAL CLOSE");
});

test("pre-open or unknown market status cannot leak a cached quote as live", () => {
  const selector = createDisplaySelector({
    market: { open: false, status: "PRE_OPEN_END" },
    live: { price: 26123.45, previousClose: 26000, receivedAt: 999000 },
    official: null
  });
  const snapshot = selector("NIFTY", 1000000);
  assert.equal(snapshot.price, null);
  assert.equal(snapshot.priceLabel, "WAITING FOR VERIFIED MARKET STATUS");
});

test("chart header and Market Overview both consume the shared display snapshot", () => {
  const start = script.indexOf("function renderIndexPriceHeader()");
  const end = script.indexOf("\nfunction updateMarket(", start);
  const header = script.slice(start, end);
  assert.match(header, /AITradeGetIndexDisplaySnapshot/);
  assert.match(header, /displaySnapshot\?\.previousClose/);
  const getStart = layout.indexOf("function getIndexData(");
  const getEnd = layout.indexOf("\n  function renderDashboardCards()", getStart);
  const cards = layout.slice(getStart, getEnd);
  assert.match(cards, /AITradeGetIndexDisplaySnapshot/);
  assert.match(cards, /displaySnapshot\?\.previousClose/);
  assert.match(cards, /hasChangeReference/);
  assert.doesNotMatch(cards, /freshIndexQuote|freshIndexPreviousClose/);

  const countdownStart = script.indexOf("function updateCandleCountdown()");
  const countdownEnd = script.indexOf("\n/* CHART FULL SCREEN */", countdownStart);
  const countdown = script.slice(countdownStart, countdownEnd);
  assert.match(countdown, /renderIndexPriceHeader\(\)/,
    "the chart must re-check quote freshness even when no new WebSocket tick arrives");
  assert.match(countdown, /ai-trade-index-quotes-updated/,
    "the visible Overview must refresh on the same one-second freshness check");
});

test("six-index REST quote refresh immediately updates the selected chart header from the same snapshot", () => {
  const start = script.indexOf("function applyAllIndexLiveQuotePayload(payload)");
  const end = script.indexOf("\nasync function refreshAllIndexLiveQuotes()", start);
  assert.ok(start >= 0 && end > start);
  const body = script.slice(start, end);
  assert.match(body, /coverageLastPrices\[index\] = ltp/);
  assert.match(body, /coveragePreviousCloses\[index\] = previousClose/);
  assert.match(body, /setCoverageCard\(index, ltp, "UPSTOX • LIVE LTP"\)/);
  assert.match(body, /renderIndexPriceHeader\(\)/);
});

test("live WebSocket tick updates the shared index quote before refreshing chart display", () => {
  const start = script.indexOf("function updateFromWebSocketTick(");
  const end = script.indexOf("async function connectUpstoxWebSocket(", start);
  assert.ok(start >= 0 && end > start);
  const body = script.slice(start, end);
  assert.match(body, /coverageLastPrices\[feedIndex\] = ltp/);
  assert.match(body, /coverageLastUpdated\[feedIndex\] = Date\.now\(\)/);
  assert.match(body, /updateMarket\(indicators\(\)\)/);
});


test("overview labels the official daily close feed separately from live quotes", () => {
  const start = layout.indexOf("const closeDiagnostics = window.AITradeGetOfficialIndexCloseDiagnostics?.() || null;");
  const end = layout.indexOf("\\n\\n    for (const item of cards)", start);
  assert.ok(start >= 0 && end > start, "official close status block must exist");
  const block = layout.slice(start, end);
  assert.match(block, /OFFICIAL DAILY CLOSE FEED/);
  assert.match(block, /Fetching official daily close data/);
  assert.doesNotMatch(block, /LIVE PRICE/);
  assert.match(block, /All available official daily closes and exchange market statuses/);
});
