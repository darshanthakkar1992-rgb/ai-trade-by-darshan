"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const script = fs.readFileSync("script.js", "utf8");
const publicScript = fs.readFileSync("cloudflare/public/script.js", "utf8");
const worker = fs.readFileSync("cloudflare/worker.js", "utf8");

test("six-index official close is fetched and displayed independently of DEMO/LIVE chart mode", () => {
  assert.equal(script, publicScript, "GitHub Pages and Worker-bundled dashboard scripts must stay identical");

  const refreshStart = script.indexOf("async function refreshOfficialIndexCloses");
  const refreshEnd = script.indexOf("async function refreshUpstoxMarketStatus", refreshStart);
  assert.ok(refreshStart >= 0 && refreshEnd > refreshStart, "official close refresh function must exist");
  const refresh = script.slice(refreshStart, refreshEnd);
  assert.ok(!refresh.includes("!isLiveMode"), "official close fetch must not stop in DEMO mode");
  assert.ok(refresh.includes("UPSTOX_OFFICIAL_DAILY_CLOSE"), "refresh must accept the daily-history-backed close payload");

  const getterStart = script.indexOf("window.AITradeGetOfficialIndexClose");
  const getterEnd = script.indexOf("window.AITradeGetIndexPrice", getterStart);
  assert.ok(getterStart >= 0 && getterEnd > getterStart, "official close getter must exist");
  assert.ok(!script.slice(getterStart, getterEnd).includes("if (!isLiveMode)"),
    "official close display must not be hidden in DEMO mode");

  const demoStart = script.indexOf("function switchToDemo()");
  const demoEnd = script.indexOf("function indiaTimeParts", demoStart);
  assert.ok(demoStart >= 0 && demoEnd > demoStart, "DEMO mode switch must exist");
  const demo = script.slice(demoStart, demoEnd);
  assert.ok(!demo.includes("officialIndexCloseSnapshot = null"), "DEMO mode must preserve the last verified official close");
  assert.ok(!demo.includes("clearInterval(officialIndexCloseTimer)"), "DEMO mode must keep official close polling active");
  assert.ok(demo.includes("refreshOfficialIndexCloses(true)"), "DEMO mode must refresh the official close");
});

test("official close route falls back to exact-index historical daily candles without using intraday closes", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-official-closes")');
  const end = worker.indexOf("// One batched quote request keeps all six index cards in sync on dashboard load.", start);
  assert.ok(start >= 0 && end > start, "official close API route must exist");
  const route = worker.slice(start, end);
  assert.ok(route.includes("api.upstox.com/v3/historical-candle/"), "fallback must use Upstox historical candle V3");
  assert.ok(route.includes('"/days/1/"'), "fallback must request completed daily candles");
  assert.ok(route.includes('fetchHistoricalCandleCached(historyUrl'), "historical daily fallback should use the edge cache");
  assert.ok(route.includes('["success", "partial_success"]'), "partial quote responses must not discard valid index rows");
  assert.ok(route.includes("matchedCloses, expectedCloses"), "response must report six-index close coverage");
  assert.ok(route.includes("UPSTOX_HISTORICAL_DAILY_CANDLE"), "source of fallback close must be explicit");
  assert.ok(!route.includes('if (!ohlcResponse.ok || ohlcBody?.status !== "success")'),
    "missing OHLC data for one or more indexes must not abort all six closes");
});

test("all six dashboard instruments retain their exchange-specific official close mappings", () => {
  const routeStart = worker.indexOf('if (url.pathname === "/api/index-official-closes")');
  const routeEnd = worker.indexOf("// One batched quote request keeps all six index cards in sync on dashboard load.", routeStart);
  const route = worker.slice(routeStart, routeEnd);
  for (const index of ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"]) {
    assert.ok(route.includes(index + ": { exchange:"), index + " official close mapping");
  }
});

test("chart header and daily change use the same verified official close as the index cards after market close", () => {
  const start = script.indexOf("function updateMarket(x)");
  const end = script.indexOf("\nfunction ", start + 1);
  assert.ok(start >= 0 && end > start, "chart market display updater must exist");
  const updateMarket = script.slice(start, end);
  const headerStart = script.indexOf("function renderIndexPriceHeader()");
  const headerEnd = script.indexOf("\nfunction updateMarket(", headerStart);
  const header = script.slice(headerStart, headerEnd);
  assert.ok(header.includes("window.AITradeGetOfficialIndexClose?.(indexName)"),
    "selected chart must read its index-specific verified official close");
  assert.ok(header.includes("window.AITradeGetIndexPrice?.(indexName)"),
    "selected chart must read the same validated quote as Market Overview");
  assert.ok(header.includes("AITradeGetIndexDisplaySnapshot"),
    "chart header must use the common exchange-status-aware display selector");
  assert.ok(header.includes("displaySnapshot?.previousClose"),
    "daily change must use the same previous-close value as Market Overview");
  assert.ok(header.includes("WAITING FOR VERIFIED MARKET STATUS"),
    "live quotes must wait for verified exchange status rather than use stale price data");
  assert.ok(updateMarket.includes("renderIndexPriceHeader()"),
    "market renderer must use the shared live index price header");
});

test("chart OHLC strip always displays the selected candle close value", () => {
  assert.equal(script, publicScript, "GitHub Pages and Worker-bundled dashboard scripts must stay identical");
  const start = script.indexOf("function renderChartOhlc(index)");
  const end = script.indexOf("\nfunction level(", start);
  assert.ok(start >= 0 && end > start, "chart OHLC renderer must exist");
  const renderer = script.slice(start, end);
  assert.ok(renderer.includes('<span class="ohlc-close">C\' + fmt(selected.close) + \'</span>'),
    "the OHLC strip must include a C field using the selected candle's close");
  assert.ok(renderer.includes("const selected = candles["), "the OHLC strip must follow the hovered or latest selected candle");
  assert.ok(renderer.includes("fmt(selected.close)"), "the displayed C must be the selected candle's close, not the daily summary price");
});

test("final CLOSING_END exchange status permits official close display and exposes missing-feed diagnostics", () => {
  const getterStart = script.indexOf("window.AITradeGetOfficialIndexClose =");
  const getterEnd = script.indexOf("window.AITradeGetIndexPrice", getterStart);
  const getter = script.slice(getterStart, getterEnd);
  assert.ok(getter.includes('["NORMAL_CLOSE", "CLOSING_END"]'),
    "the completed closing phase must count as a closed market for official close display");

  const layout = fs.readFileSync("dashboard-layout.js", "utf8");
  assert.ok(layout.includes('["NORMAL_CLOSE", "CLOSING_END"]'),
    "dashboard closed-market label must agree with official close getter");
  assert.ok(layout.includes("dashboardOfficialCloseStatus"),
    "dashboard must show live official-close feed coverage diagnostics");
  assert.ok(script.includes("AITradeGetOfficialIndexCloseDiagnostics"),
    "script must expose sanitized close coverage and exchange status details");
  assert.ok(script.includes("officialIndexCloseLastError"),
    "failed close fetches must retain a visible diagnostic instead of being silently swallowed");
});


test("official close API returns previous close from the same daily source", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-official-closes")');
  const end = worker.indexOf("// One batched quote request keeps all six index cards in sync on dashboard load.", start);
  const route = worker.slice(start, end);
  assert.ok(route.includes("previousClose: previous?.close ?? null"),
    "OHLC quote should retain its previous-session close");
  assert.ok(route.includes("previousSessionDate: previous?.sessionDate ?? null"),
    "previous close must carry its session date");
  assert.ok(route.includes("candles.find(row => row.sessionDate < closeDate)"),
    "historical fallback should resolve the close before the selected official close");
  assert.ok(route.includes('previousCloseSource = "UPSTOX_HISTORICAL_DAILY_CANDLE"'),
    "the fallback source for previous close must be explicit");
});
