"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const layout = fs.readFileSync("dashboard-layout.js", "utf8");
const html = fs.readFileSync("index.html", "utf8");
const styles = fs.readFileSync("styles.css", "utf8");
const script = fs.readFileSync("script.js", "utf8");
const chartEngine = fs.readFileSync("chart-engine.js", "utf8");
const publicChartEngine = fs.readFileSync("cloudflare/public/chart-engine.js", "utf8");
const scanner = fs.readFileSync("multi-market-scanner.js", "utf8");
const paperTrading = fs.readFileSync("multi-index-paper-trading.js", "utf8");

test("Dashboard keeps index card DOM stable during periodic quote updates", () => {
  assert.match(layout, /const dashboardCardNodes = new Map\(\)/);
  const start = layout.indexOf("function renderDashboardCards()");
  const end = layout.indexOf("function renderPreviousDayLevels()", start);
  const body = layout.slice(start, end);
  assert.doesNotMatch(body, /host\.replaceChildren\(/);
  assert.match(body, /article\.parentElement !== host/);
  assert.match(body, /dashboardCardNodes\.set\(item\.index, article\)/);
});

test("Previous-day levels and live signal cards skip unchanged DOM replacements", () => {
  assert.match(layout, /previousDayLevelsSignature/);
  assert.match(layout, /liveSignalCardsSignature/);
  assert.match(layout, /function commitLiveSignalCards\(/);
  assert.match(layout, /if \(signature === previousDayLevelsSignature\) return/);
});

test("Dashboard refresh is aligned to the quote cadence and avoids animated full-page scroll", () => {
  assert.match(layout, /window\.setInterval\(refresh, 3000\)/);
  assert.doesNotMatch(layout, /scrollIntoView\(\{ behavior: "smooth"/);
});

test("Market Overview cards render immediately on each validated WebSocket tick batch", () => {
  assert.match(script, /if \(validTicks\) \{[\s\S]*?window\.dispatchEvent\(new Event\("ai-trade-index-quotes-updated"\)\)/);
  assert.match(layout, /window\.addEventListener\("ai-trade-index-quotes-updated", \(\) => \{[\s\S]*?renderDashboardCards\(\);/);
});

test("main Dashboard does not show the Upstox provider/read-only banner", () => {
  assert.doesNotMatch(layout, /UPSTOX DATA\s*•\s*READ-ONLY/i);
  assert.doesNotMatch(layout, /Verified Upstox 5-minute candles/i);
  assert.doesNotMatch(layout, /dashboardDataSource|dashboard-data-panel/);
  assert.doesNotMatch(html, /Upstox market data\s*•\s*Signal-only mode/i);
});

test("Market Overview and per-index chart detail are separate dashboard panels", () => {
  assert.match(layout, /id="dashboardMarketOverviewContent"/);
  assert.match(layout, /id="dashboardIndexDetail"/);
  assert.match(layout, /id="dashboardBackToOverview"/);
  assert.match(layout, /id="dashboardDetailTitle"/);
});

test("each index opens its own chart detail page without selecting the Live Signals tab", () => {
  assert.match(layout, /function openIndexDetail\(index\)/);
  assert.match(layout, /article\.querySelector\("\.dashboard-index-row"\)\?\.addEventListener\("click"/);
  assert.match(layout, /openIndexDetail\(article\.dataset\.index\)/);
  assert.match(layout, /activateView\("dashboard"\)/);
  assert.doesNotMatch(layout, /activateView\("signals"\);\s*byId\("dashboardChartMount"\)/);
});

test("Angel-style chart engine is wired to the live chart panel with canvas fallback", () => {
  assert.match(html, /lightweight-charts@5\.4\.0/);
  assert.match(html, /chart-engine\.js\?v=20261226-02/);
  assert.match(html, /id="chart-engine"/);
  assert.match(html, /id="chart"/);
  assert.match(chartEngine, /CandlestickSeries/);
  assert.match(chartEngine, /BarSeries/);
  assert.match(chartEngine, /data-chart-range/);
  assert.match(chartEngine, /data-ema/);
  assert.match(chartEngine, /chartDrawHorizontal/);
  assert.match(chartEngine, /chartDrawTrendline/);
  assert.match(chartEngine, /chartLatest.*setRange\("1D"/s, "LATEST must restore the default 1D view");
  assert.match(chartEngine, /oldCount === 0 \|\| scopeChanged/, "index/timeframe changes must reset to the default 1D view");
  assert.equal(publicChartEngine, chartEngine, "root and Cloudflare chart engines must stay identical");
});

test("chart and overview mounts belong to index detail; the Option Chain stays outside it", () => {
  const detailStart = layout.indexOf('id="dashboardIndexDetail"');
  const signalsStart = layout.indexOf('id="view-signals"');
  const detailMarkup = layout.slice(detailStart, signalsStart);
  const signalsMarkup = layout.slice(signalsStart, layout.indexOf('id="view-orders"'));
  for (const id of ["dashboardModeMount", "dashboardInstallMount", "dashboardChartMount", "dashboardOverviewMount", "dashboardOptionMount"]) {
    assert.ok(detailMarkup.includes('id="' + id + '"'), id + " must be in the index detail page");
    assert.ok(!signalsMarkup.includes('id="' + id + '"'), id + " must not be in Live Signals");
  }
  assert.ok(signalsMarkup.includes('id="dashboardSignalCards"'));
  assert.doesNotMatch(detailMarkup, /id="optionChainPanel"/);
  assert.match(layout, /id = "dashboardOptionStorageMount"[\s\S]*?hidden = true/);
  assert.match(layout, /move\("#optionChainPanel", "dashboardOptionStorageMount"\)/);
  assert.match(layout, /body\.appendChild\(panel\)[\s\S]*optionChainModal\.hidden = false/);
  assert.match(layout, /const mount = byId\("dashboardOptionStorageMount"\)/);
});

test("Background validation diagnostics appear only on Dashboard, not in other tabs", () => {
  const dashboardStart = layout.indexOf('id="view-dashboard"');
  const signalsStart = layout.indexOf('id="view-signals"');
  const ordersStart = layout.indexOf('id="view-orders"');
  const paperStart = layout.indexOf('id="view-paper"');
  const historyStart = layout.indexOf('id="view-history"');
  const dashboardMarkup = layout.slice(dashboardStart, signalsStart);
  const otherTabMarkup = layout.slice(signalsStart, historyStart);
  assert.match(dashboardMarkup, /id="dashboardDiagnosticsMount"/);
  assert.doesNotMatch(otherTabMarkup, /dashboardDiagnosticsMount|Background Signal Validation|Advanced feed and scanner diagnostics/);
  assert.match(layout, /move\("#multiIndexScannerPanel", "dashboardDiagnosticsMount"\)/);
  assert.match(layout, /move\("#backgroundSignalPanel", "dashboardDiagnosticsMount"\)/);
  assert.match(layout, /window\.MultiIndexScanner\?\.renderLatest\?\.\(\)/);
});


test("Orders shows only NO ACTIVE ORDERS before any paper trade exists", () => {
  assert.match(layout, /id="dashboardOrdersEmpty"[^>]*>NO ACTIVE ORDERS/);
  assert.match(layout, /function renderOrdersState\(\)/);
  assert.match(layout, /getPositions\?\.\(\)/);
  assert.match(layout, /getHistory\?\.\(\)/);
  assert.match(layout, /if \(empty\) empty\.hidden = hasActiveOrders/);
  assert.match(layout, /multiPanel\.hidden = !hasActiveOrders/);
  assert.match(layout, /legacyRows = byId\("paperJournalRows"\)/);
  assert.match(layout, /legacyPanel\.hidden = !hasLegacyHistory/);
  assert.doesNotMatch(layout, /legacyCount = Number\.parseInt\(byId\("paperTradeCount"/);
});

test("Open paper positions render as compact live-P&L cards rather than a wide table", () => {
  assert.match(html, /id="multiIndexPaperOpenCards"/);
  assert.doesNotMatch(html, /id="multiIndexPaperOpenRows"/);
  assert.match(paperTrading, /multiIndexPaperOpenCards/);
  assert.match(paperTrading, /requestManualExit/);
  assert.match(styles, /paper-open-position-card/);
  assert.match(styles, /paper-open-position-pnl/);
});

test("Orders active and completed sections are hidden independently when empty", () => {
  assert.match(layout, /dashboard-active-orders-block/);
  assert.match(layout, /dashboard-completed-orders-block/);
  assert.match(layout, /activeBlock\.hidden = !hasActiveOrders/);
  assert.match(layout, /recentSection\.hidden = !hasCompletedToday/);
  assert.match(styles, /\.orders-empty-state\[hidden\]/);
});


test("Option Chain shows real expiry choices and the complete CE/PE strike ladder", () => {
  assert.match(html, /id="optionExpirySelect"/);
  assert.match(html, /id="optionChainSpot"/);
  assert.match(html, /id="optionChainStrikeCount"/);
  assert.match(html, /colspan="23"/);
  for (const label of ["CALL OPTIONS • CE", "PUT OPTIONS • PE", "STRIKE PRICE",
    "BID QTY", "ASK QTY", "CHG OI", "VOLUME", "IV %", "GREEKS"]) {
    assert.ok(html.includes(label), "option-chain table must show " + label);
  }
  for (const field of ["availableExpiries", "closePrice", "optionChainSelectedExpiry",
    "renderOptionChainRows", "optionChainExpiryIndex"]) {
    assert.ok(script.includes(field), "option-chain runtime must support " + field);
  }
  assert.match(script, /optionExpirySelect.*addEventListener/);
  assert.match(styles, /\.option-chain-table/);
  assert.match(styles, /\.option-atm-row/);
});


test("Option Chain exposes LTP, OI, Greeks and the complete Full Chain view", () => {
  for (const view of ["ltp", "oi", "greeks", "full"]) {
    assert.match(html, new RegExp('data-option-view="' + view + '"'));
    assert.match(styles, new RegExp('data-view="' + view + '"'));
  }
  assert.match(html, /data-option-view="ltp"[^>]*aria-pressed="true"[^>]*>LTP</);
  assert.match(html, /data-option-view="full"[^>]*aria-pressed="false"[^>]*>FULL CHAIN</);
  assert.match(html, /id="optionChainTable"[^>]*data-view="ltp"/);
  assert.match(script, /full:\s*\{\s*callSpan:\s*11,\s*putSpan:\s*11/);
  assert.match(script, /setOptionChainView\("ltp"\)/);
  assert.match(styles, /\.option-chain-table\[data-view="full"\]\{width:max-content;min-width:2380px\}/);
  assert.match(styles, /#dashboardOptionChainModal \.option-chain-view-buttons\{grid-template-columns:repeat\(4,minmax\(0,1fr\)\)\}/);
  assert.match(html, /id="optionChainViewHint"/);
  assert.match(html, /id="optionChainTable"[^>]*data-view="ltp"/);
  assert.match(script, /function setOptionChainView\(view\)/);
  assert.match(script, /option-strike-pcr/);
  assert.match(script, /putOiForPcr \/ callOiForPcr/);
});


test("Option Chain uses page vertical scrolling and keeps only horizontal table scrolling", () => {
  assert.match(styles, /\.option-chain-table-wrap\{[^}]*max-height:none;overflow-x:auto;overflow-y:hidden/s);
  assert.doesNotMatch(styles, /\.option-chain-table-wrap\{[^}]*max-height:(?:560|650)px/);
  assert.match(styles, /\.option-chain-table thead th\{\s*position:static/);
  assert.match(script, /const optionChainRowsFragment = document\.createDocumentFragment\(\)/);
  assert.match(script, /body\.replaceChildren\(optionChainRowsFragment\)/);
  assert.match(script, /optionChainScrollBox\.scrollLeft = optionChainScrollLeft/);
  assert.doesNotMatch(script, /optionChainScrollBox\.scrollTop/);
});

test("Option Chain strike prices have explicit readable text colours in both themes", () => {
  assert.match(styles, /\.option-chain-table td\.option-strike-cell>strong\{color:#f4f8ff!important\}/);
  assert.match(styles, /body\.ui-light \.option-chain-table td\.option-strike-cell>strong\{color:#173a5c!important\}/);
  assert.match(styles, /option-atm-row td\.option-strike-cell>strong\{color:#fff2ad!important\}/);
  assert.match(styles, /body\.ui-light \.option-chain-table tbody tr\.option-atm-row td\.option-strike-cell>strong\{color:#332800!important\}/);
});


test("Option Chain LTP uses green/red change direction instead of fixed white", () => {
  assert.match(script, /\[optionChainPrice\(call\.ltp\), "option-ltp-cell " \+ callChangeClass\]/);
  assert.match(script, /\[optionChainPrice\(put\.ltp\), "option-ltp-cell " \+ putChangeClass\]/);
  assert.match(styles, /\.option-chain-table \.option-ltp-cell\.option-positive\{color:#37dfa0/);
  assert.match(styles, /\.option-chain-table \.option-ltp-cell\.option-negative\{color:#ff7c8d/);
  assert.match(styles, /body\.ui-light \.option-chain-table \.option-ltp-cell:not\(\.option-positive\):not\(\.option-negative\)\{color:#20334c!important\}/);
  assert.match(styles, /body\.ui-light \.option-chain-table \.option-ltp-cell\.option-positive\{color:#08733e!important\}/);
  assert.match(styles, /body\.ui-light \.option-chain-table \.option-ltp-cell\.option-negative\{color:#bf263d!important\}/);
});


test("dashboard periodic refresh updates only the active view and avoids idle settings sync", () => {
  const start = layout.indexOf("  function refresh() {");
  const end = layout.indexOf("  refresh();", start);
  assert.ok(start >= 0 && end > start);
  const body = layout.slice(start, end);
  assert.match(body, /!byId\("view-dashboard"\)\?\.hidden/);
  assert.match(body, /renderLiveSignalCards\(\)/);
  assert.match(body, /syncCompletedSignalNotifications\(\)/);
  assert.match(body, /!byId\("view-paper"\)\?\.hidden/);
  assert.match(body, /!byId\("view-orders"\)\?\.hidden/);
  assert.doesNotMatch(body, /syncSettingsDialog\(\)/);
  assert.match(layout, /view === "orders" \|\| view === "paper"\) window\.MultiIndexPaperTrading\?\.render/);
});


test("Market Overview first paint defers the live decoder and detail-only option-chain table", () => {
  assert.doesNotMatch(html, /<script\s+defer\s+src="https:\/\/cdn\.jsdelivr\.net\/npm\/protobufjs/);
  assert.match(layout, /window\.AITradeDashboardLayoutReady = true/);
  assert.match(layout, /window\.setTimeout\(\(\) => window\.AITradeRenderOptionChain\?\.\(\), 0\)/);
  assert.match(script, /if \(!dashboardDetail \|\| dashboardDetail\.hidden\) return/);
});


test("Market Overview publishes all six primary 5-minute feeds before the 60-feed scan completes", () => {
  assert.match(script, /MultiIndexScanner\?\.warmOverview\?\.\(\)/);
  assert.match(scanner, /async function warmOverview\(\)/);
  assert.match(scanner, /async function fetchPrimaryResults\(tasks\)/);
  const liveStart = scanner.indexOf("async function refresh()");
  const liveEnd = scanner.indexOf("async function refreshHistorical()", liveStart);
  const liveRefresh = scanner.slice(liveStart, liveEnd);
  assert.match(liveRefresh, /fetchPrimaryResults\(tasks\.slice\(0, INDEXES\.length\)\)/);
  assert.match(liveRefresh, /lastResults = progressRows;\s*lastScanAt = scanStartedAt;/);
  assert.match(layout, /function hasCompletePrimaryOverview\(rows\)/);
  assert.match(layout, /if \(!hasCompletePrimaryOverview\(rows\)\) return/);
});


test("each index card has a separate Option Chain action that does not open the chart", () => {
  assert.match(layout, /dashboard-option-chain-btn/);
  assert.match(layout, /openOptionChain\(article\.dataset\.index, event\.currentTarget\)/);
  assert.match(layout, /event\.stopPropagation\(\)/);
  assert.match(layout, /function openOptionChain\(index, trigger\)/);
  assert.match(layout, /activateView\("dashboard"\);\s*showMarketOverview\(\)/);
  assert.match(layout, /body\.appendChild\(panel\)/);
  assert.match(layout, /function closeOptionChain\(\)/);
  assert.match(layout, /optionChainModal\.hidden = false/);
  assert.match(styles, /\.dashboard-option-chain-modal\{[^}]*position:fixed/s);
  assert.match(styles, /body\.dashboard-option-chain-open\{overflow:hidden\}/);
});

test("Option Chain popup keeps the Dashboard behind it and closes without navigating to the chart", () => {
  assert.match(layout, /dashboardOptionChainModalBody/);
  assert.match(layout, /data-option-chain-dismiss/);
  assert.match(layout, /Escape" && !optionChainModal\.hidden\) closeOptionChain/);
  assert.match(layout, /showMarketOverview\(\);[\s\S]*body\.appendChild\(panel\)/);
  assert.doesNotMatch(layout, /openOptionChain\(index, trigger\)[\s\S]{0,900}openIndexDetail\(/);
});

test("Option Chain underlying spot is marked live only from a validated WebSocket tick", () => {
  assert.match(html, /id="optionChainSpotStatus"/);
  assert.match(script, /function updateFromWebSocketTick[\s\S]*?optionSpotStatus\.textContent = "LIVE • " \+ timeText/);
  assert.match(script, /optionSpotTickFresh = lastWsTickAt > 0/);
  assert.match(script, /CHAIN SNAPSHOT • NOT A LIVE TICK/);
});


test("Live Signals displays fresh scanner candidates while the paper monitor is enabled", () => {
  assert.match(layout, /isFreshSignalCandidate\?\.\(row, now\)/);
  assert.match(layout, /const candidateRows = scannerRows/);
  assert.match(layout, /\["CHAIN LTP", formatPremium\(contract\.ltp\)\]/);
  for (const label of ["SPOT ENTRY", "SPOT TARGET", "SPOT SL"]) {
    assert.ok(layout.includes(label), "live signal card must label " + label + " as underlying levels");
  }
  const liveStart = script.indexOf("function switchToLive()");
  const liveEnd = script.indexOf("/* TIMEFRAME */", liveStart);
  const liveBody = script.slice(liveStart, liveEnd);
  assert.match(liveBody, /MultiIndexPaperTrading\?\.start\?\.\(\{ allowNewEntries: true \}\)/);
  assert.doesNotMatch(liveBody, /MultiIndexPaperTrading\?\.start\?\.\(\)/);
});


test("Live Signals labels underlying exits as EARLY EXIT and reserves SL HIT for option premium stop", () => {
  const start = layout.indexOf("const recentExits =");
  const end = layout.indexOf("for (const event of recentExits)", start);
  assert.ok(start >= 0 && end > start, "recent paper exits must be rendered in Live Signals");
  const recentExitBlock = layout.slice(start, end);
  assert.match(recentExitBlock, /reason\.includes\("EARLY_EXIT"\) \|\| reason\.startsWith\("UNDERLYING_"\)/);
  assert.match(recentExitBlock, /reason === "TARGET" \? "TARGET"/);
  assert.match(recentExitBlock, /reason === "STOP_LOSS" \? "SL HIT"/);
  assert.doesNotMatch(recentExitBlock, /reason\.includes\("STOP_LOSS"\)/,
    "an underlying stop must not be mislabeled as an option-premium SL hit");
});

test("Market Overview shows point and percent changes and does not wait for candle warm-up to show live quotes", () => {
  const getStart = layout.indexOf("function getIndexData(");
  const getEnd = layout.indexOf("\n  function renderDashboardCards()", getStart);
  const cards = layout.slice(getStart, getEnd);
  assert.match(layout, /function sessionChange\([\s\S]*?previousCloseOverride = null/);
  assert.match(layout, /return \{ points, percent, previousClose \}/);
  assert.match(cards, /const displaySnapshot = window\.AITradeGetIndexDisplaySnapshot\?\.\(index, now\)/);
  assert.doesNotMatch(cards, /scannerMode === "live"\s*\?\s*window\.AITradeGetIndexDisplaySnapshot/);
  assert.match(cards, /displaySnapshot\?\.source === "UPSTOX_LIVE_INDEX_QUOTE"/);
  assert.doesNotMatch(cards, /freshIndexQuote|freshIndexPreviousClose/);
  assert.match(layout, /displaySnapshot\?\.previousClose/);
  assert.match(cards, /hasChangeReference/);
  const signalQuoteStart = layout.indexOf("function freshIndexQuote(");
  const signalQuoteEnd = layout.indexOf("\n  function scannerRowIsFresh(", signalQuoteStart);
  const signalQuote = layout.slice(signalQuoteStart, signalQuoteEnd);
  assert.match(signalQuote, /AITradeGetIndexDisplaySnapshot/);
  assert.doesNotMatch(layout, /function freshIndexPreviousClose/);
  assert.match(layout, /dashboard-change-points/);
  assert.match(layout, /dashboard-change-percent/);
  assert.match(script, /let coveragePreviousCloses = \{\}/);
  assert.match(script, /Number\(ltpc\?\.cp\)/);
  assert.match(script, /previousClose: Number\.isFinite\(previousClose\)/);
  assert.match(styles, /\.dashboard-change-points/);
  assert.match(styles, /\.dashboard-change-percent/);
});


test("Market Overview quote prefetch runs alongside status verification and is displayed only after OPEN is confirmed", () => {
  const start = script.indexOf("async function refreshAllIndexLiveQuotes()");
  const end = script.indexOf("function startAllIndexCoverageFeeds()", start);
  assert.ok(start >= 0 && end > start);
  const body = script.slice(start, end);
  assert.doesNotMatch(body, /!isIndianMarketSession\(new Date\(\)\).*return/);
  assert.match(body, /QUOTES READY • VERIFYING MARKET STATUS/);
  assert.match(body, /!hasFreshUpstoxMarketStatus\(\) \|\| upstoxMarketStatus\.open !== true/);
  assert.match(body, /applyAllIndexLiveQuotePayload\(pending\)/);
  assert.match(script, /coveragePendingOverviewPayload/);
});


test("Dashboard Overall Performance aggregates all six indices and displays only three accuracy percentages", () => {
  assert.match(layout, /<h3>Overall Performance<\/h3>/);
  assert.match(layout, /All six indices • Closed paper trades/);
  assert.match(layout, /id="dashboardProfitPct"/);
  assert.match(layout, /id="dashboardLossPct"/);
  assert.match(layout, /id="dashboardAccuracyPct"/);
  assert.doesNotMatch(layout, /dashboardBreakEvenPct|dashboardClosedSignals|Break-even %|Closed Signals/);
  const accuracyStart = layout.indexOf("function renderAccuracy()");
  const accuracyEnd = layout.indexOf("function tradeTypeForInterval", accuracyStart);
  const accuracyBody = layout.slice(accuracyStart, accuracyEnd);
  assert.match(accuracyBody, /getAccuracySummary\?\.\(\)/);
  assert.doesNotMatch(accuracyBody, /getIndexPerformanceSummary/);
  assert.match(layout, /overallAccuracyPercent/);
  assert.match(styles, /dashboard-accuracy-grid\{display:grid;grid-template-columns:repeat\(auto-fit,minmax\(105px,1fr\)\)/);
});

test("Paper Trading shows one index-wise performance table for all six indices", () => {
  assert.match(layout, /Index-wise Paper Performance/);
  assert.match(layout, /id="dashboardIndexPerformanceRows"/);
  assert.match(layout, /function renderIndexPerformance\(\)/);
  assert.match(layout, /INDEXES\.map\(index => getSummary\(index\)\)/);
  assert.match(layout, /renderIndexPerformance\(\)/);
  assert.doesNotMatch(layout, /renderNiftyPaperPerformance|NIFTY Paper Performance/);
  assert.match(layout, /PROFIT %/);
  assert.match(layout, /LOSS %/);
  assert.match(layout, /OVERALL ACCURACY/);
  assert.match(layout, /NET POINTS/);
  assert.doesNotMatch(layout, /dashboardLegacyMetricsMount/);
  assert.match(styles, /dashboard-index-performance-table/);
});


test("Completed signal details are not shown inside index detail; History opens the shared card", () => {
  const detailStart = layout.indexOf('id="dashboardIndexDetail"');
  const signalsStart = layout.indexOf('id="view-signals"');
  const detailMarkup = layout.slice(detailStart, signalsStart);
  assert.doesNotMatch(detailMarkup, /Signal History|dashboardSignalHistory/);
  assert.match(layout, /dashboardSignalHistoryRows/);
  assert.match(layout, /function makeSignalDetailCard\(item/);
  for (const label of ["ENTRY PREMIUM", "ACTUAL EXIT", "EXIT REASON", "RESULT"]) {
    assert.ok(layout.includes('makeField("' + label + '"'), label + " must appear in the shared detail card");
  }
  assert.match(paperTrading, /entryPremium: position\.entryPremium, targetPremium: position\.targetPremium/);
  assert.match(paperTrading, /stopLossPremium: position\.stopLossPremium, exitPremium, points/);
  assert.match(paperTrading, /reason, entryTime: position\.entryTime, exitTime:/);
});

test("Signal inbox and History share deployment assets across GitHub Pages and Cloudflare", () => {
  assert.match(styles, /\.dashboard-notification-row/);
  assert.match(styles, /\.dashboard-signal-history-row/);
  assert.match(html, /styles\.css\?v=20261226-chart-01/);
  assert.match(html, /script\.js\?v=20261226-chart-01/);
  assert.match(html, /dashboard-layout\.js\?v=20261226-03/);
  assert.equal(fs.readFileSync("cloudflare/public/dashboard-layout.js", "utf8"), layout);
  assert.equal(fs.readFileSync("cloudflare/public/index.html", "utf8"), html);
  assert.equal(fs.readFileSync("cloudflare/public/styles.css", "utf8"), styles);
  assert.equal(fs.readFileSync("cloudflare/public/script.js", "utf8"), script);
  assert.equal(fs.readFileSync("cloudflare/public/sw.js", "utf8"), fs.readFileSync("sw.js", "utf8"));
});

test("Signal notifications open the shared detail card and History uses one-line rows", () => {
  assert.match(layout, /dashboardSignalNotificationLayer/);
  assert.match(layout, /function openSignalNotificationCenter\(\)/);
  assert.match(layout, /function openSignalNotificationDetail\(item\)/);
  assert.match(layout, /makeSignalDetailCard\(item\.snapshot/);
  assert.match(layout, /function renderSignalHistoryRows\(\)/);
  assert.match(layout, /dashboardSignalHistoryRows/);
  assert.match(layout, /function addSignalNotification\(/);
  assert.match(layout, /AITradeSendMarketNotification/);
  assert.match(layout, /liveSignalUnreadBadge/);
  assert.match(layout, /if \(view === "signals"\) markLiveSignalsRead\(\)/);
  assert.doesNotMatch(layout, /dashboardIndexSignalHistory|renderIndexSignalHistory/);
  assert.match(layout, /syncCompletedSignalNotifications\(\)/);
});

test("Browser notification clicks can deep-link to the matching signal card", () => {
  assert.match(script, /AITradeSendMarketNotification = sendMarketNotification/);
  assert.match(script, /notificationId: tag/);
  assert.match(fs.readFileSync("sw.js", "utf8"), /notificationId/);
  assert.match(fs.readFileSync("sw.js", "utf8"), /client\.navigate\(target\)/);
});
