"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const script = fs.readFileSync("script.js", "utf8");

test("Upstox V3 subscription batches all resolved official index instrument keys", () => {
  assert.match(script, /socket\.send\(new TextEncoder\(\)\.encode\(JSON\.stringify\(subscription\)\)\)/);
  assert.match(script, /Object\.values\(coverageInstrumentKeys\)/);
  assert.match(script, /instrumentKeys: missing/);
  assert.match(script, /subscribeAvailableIndexFeeds\(\)/);
  assert.match(script, /liveWsSubscribedKeys\.add\(key\)/);
  assert.match(script, /liveIndexInstrumentOwner !== selectedIndex/);
});

test("V3 feed decoder maps each subscribed index key to its own fresh LTPC price", () => {
  assert.match(script, /for \(const \[index, key\] of Object\.entries\(coverageInstrumentKeys\)\)/);
  assert.match(script, /feeds\[key\]/);
  assert.match(script, /WEBSOCKET V3 • LIVE TICK/);
  assert.doesNotMatch(script, /feeds\["NSE_INDEX\|Nifty 50"\]/);
  assert.match(script, /feed\?\.ltpc/);
  assert.match(script, /fullFeed\?\.indexFF\?\.ltpc/);
});

test("shared WebSocket watchdog uses valid activity from any subscribed index", () => {
  assert.ok(script.includes("const lastValidActivity = lastAnyIndexTickAt || lastWsConnectionAt"));
  assert.ok(script.includes("let lastAnyIndexTickAt = 0;"));
  assert.match(script, /lastAnyIndexTickAt = Date\.now\(\)/);
  assert.match(script, /socket\.onclose = event =>/);
  assert.match(script, /event\?\.code/);
  assert.match(script, /messages received /);
  assert.match(script, /MARKET CLOSED • WEBSOCKET IDLE/);
});

test("WebSocket subscription waits for fresh exchange status and selected instrument identity", () => {
  const start = script.indexOf("async function connectUpstoxWebSocket()");
  const end = script.indexOf("async function refreshLiveCandles()", start);
  const body = script.slice(start, end);
  assert.match(body, /const selectedIndex = indexName/);
  assert.match(body, /const instrumentKey = liveIndexInstrumentKey/);
  assert.match(body, /if \(!isIndianMarketSession\(new Date\(\)\)\)/);
  assert.match(body, /liveIndexInstrumentOwner !== selectedIndex/);
  assert.match(body, /if \(!isIndianMarketSession\(new Date\(\)\)\) \{[\s\S]*?UPSTOX STATUS UNKNOWN/);
});

test("authenticated server-side WebSocket relay connection is single-flight across concurrent refresh callers", () => {
  assert.ok(script.includes("let liveWsAuthInFlight = false;"));
  const start = script.indexOf("async function connectUpstoxWebSocket()");
  const end = script.indexOf("async function refreshSelectedIndexOverviewCandles", start);
  assert.ok(start >= 0 && end > start);
  const body = script.slice(start, end);
  assert.match(body, /if \(liveWsReconnectTimer \|\| liveWsAuthInFlight\) return/);
  assert.ok(body.indexOf("liveWsAuthInFlight = true;") < body.indexOf("new WebSocket(relayUrl.toString())"));
  assert.match(body, /finally \{\s*liveWsAuthInFlight = false;/);
});

test("WebSocket reconnect timer prevents overlapping retry attempts", () => {
  assert.match(script, /if \(liveWsReconnectTimer \|\| liveWsAuthInFlight\) return;[\s\S]*?liveWs\.readyState/);
});


test("intraday candles and heavyweight polling require an open market; option chain retains closed-market snapshots", () => {
  assert.match(script, /function startIntradayLivePolling\(\) \{[\s\S]*?!isIndianMarketSession\(\)/);
  assert.match(script, /async function refreshOptionChain\(\) \{[\s\S]*?if \(!isLiveMode\) return;[\s\S]*?const marketOpenAtStart = isIndianMarketSession\(\)/);
  assert.match(script, /MARKET CLOSED • LAST UPSTOX SNAPSHOT • NOT LIVE/);
  assert.match(script, /CACHED LAST SNAPSHOT • NOT LIVE/);
  assert.match(script, /ai-trade-by-darshan-option-chain-v1:/);
  assert.match(script, /async function refreshHeavyweights\(\) \{[\s\S]*?!isIndianMarketSession\(\)/);
  assert.match(script, /function hasFreshUpstoxMarketStatus\(now = Date\.now\(\)\)/);
});

test("Upstox market close stops scanner and all intraday polling timers", () => {
  assert.match(script, /if \(!payload\.open\) \{[\s\S]*?stopIntradayLivePolling\(\)[\s\S]*?MultiIndexScanner\.stop\(\)/);
  assert.match(script, /function stopIntradayLivePolling\(\)[\s\S]*?liveQuoteTimer = futureCandleTimer = optionChainTimer = heavyweightTimer = null/);
});

test("paper signal entry is blocked when Upstox status is closed, stale, or unknown", () => {
  assert.match(script, /if \(!isIndianMarketSession\(new Date\(now\)\)\) \{[\s\S]*?UPSTOX STATUS UNKNOWN[\s\S]*?NO NEW PAPER ENTRY/);
  assert.match(script, /function updateScenarioStatus\(\) \{[\s\S]*?if \(!isIndianMarketSession\(\)\)/);
});


test("market-closed and unknown Upstox status return before any new paper entry can be created", () => {
  const start = script.indexOf("function updateLiveAnalysis() {");
  const end = script.indexOf("/* EDUCATIONAL SIGNAL */", start);
  assert.ok(start >= 0 && end > start, "live analysis function must be present");
  const body = script.slice(start, end);
  const closedGuard = body.lastIndexOf("if (!isIndianMarketSession(new Date(now)))");
  const candidateEvaluation = body.indexOf("MarketMath.evaluateLiveSetup({");
  const paperEntryCreation = body.indexOf("activePaperTrade = {", candidateEvaluation);
  assert.ok(closedGuard >= 0, "market session guard must exist");
  assert.ok(candidateEvaluation > closedGuard, "closed/unknown status must return before strategy evaluation");
  assert.ok(paperEntryCreation > candidateEvaluation, "paper entry creation must follow strategy validation");
  assert.match(body.slice(closedGuard, candidateEvaluation), /NO NEW PAPER ENTRY/);
});

test("late asynchronous live responses are ignored after switching out of live mode", () => {
  assert.match(script, /const payload = await response\.json\(\)\.catch\(\(\) => \(\{\}\)\);\s*if \(!isLiveMode \|\| exchange !== marketExchangeForIndex\(\)\) return/);
  assert.ok(script.includes("const rawResponse = await response.text();") && script.includes("indexName !== selectedIndex"));
  assert.match(script, /async function refreshHeavyweights\(\) \{[\s\S]*?if \(!isLiveMode\) return/);
  assert.match(script, /async function refreshOptionChain\(\) \{[\s\S]*?if \(!isLiveMode\) return/);
});


test("closed-market futures status clearly labels retained volume and VWAP as historical", () => {
  assert.match(script, /closed \? \(futureFeedConnected \? "HISTORICAL • LAST SESSION " \+ futuresStatus/);
});



test("market close and unknown status start the historical-only scanner", () => {
  assert.match(script, /if \(window\.MultiIndexScanner\) window\.MultiIndexScanner\.startHistorical\(\)/);
});


test("closed market labels the saved candle snapshot as historical, not live", () => {
  assert.match(script, /historicalCandleCount = candles\.filter\(candle => !candle\.provisional && !candle\.localLive\)\.length/);
  assert.match(script, /OFFICIAL .*MIN CANDLES • HISTORICAL/);
  assert.match(script, /LAST CANDLE SNAPSHOT • STATUS UNVERIFIED/);
});


test("WebSocket ticks cannot overwrite a different selected index", () => {
  const tickStart = script.indexOf("function updateFromWebSocketTick(");
  const tickEnd = script.indexOf("async function connectUpstoxWebSocket(", tickStart);
  const tickBody = script.slice(tickStart, tickEnd);
  assert.match(tickBody, /feedIndex !== indexName/);
  assert.match(tickBody, /currentSelectedCandleBucket\(now, timeframeMinutes\)/);
});

test("one stable V3 WebSocket streams all six indexes without depending on chart selection", () => {
  const start = script.indexOf("async function connectUpstoxWebSocket(");
  const end = script.indexOf("async function refreshSelectedIndexOverviewCandles", start);
  const body = script.slice(start, end);
  assert.match(body, /const activeIndex = indexName/);
  assert.match(body, /for \(const \[index, key\] of Object\.entries\(coverageInstrumentKeys\)\)/);
  assert.match(body, /lastAnyIndexTickAt = Date\.now\(\)/);
  assert.match(body, /No fresh LTPC tick received from any subscribed index/);
  const messageStart = body.indexOf("socket.onmessage");
  const messageEnd = body.indexOf("socket.onerror", messageStart);
  const messageBody = body.slice(messageStart, messageEnd);
  assert.doesNotMatch(messageBody, /indexName !== selectedIndex/);
  assert.doesNotMatch(messageBody, /liveIndexInstrumentKey !== instrumentKey/);
});

test("selected-index candle refresh updates its own headline price and indicators", () => {
  const start = script.indexOf("async function refreshLiveCandles(");
  const end = script.indexOf("// WebSocket V3 supplies", start);
  const body = script.slice(start, end);
  assert.match(body, /const selectedIndex = indexName/);
  assert.match(body, /payload\.index !== selectedIndex/);
  assert.match(body, /price = candles\[candles\.length - 1\]\.close/);
  assert.match(body, /updateMarket\(indicators\(\)\);\s*drawChart\(\);/);
});

test("futures VWAP and volume are valid only for the selected index's own 5-minute feed", () => {
  const start = script.indexOf("function futureVolumeMetrics()");
  const end = script.indexOf("function indicators(", start);
  const body = script.slice(start, end);
  assert.match(body, /futureIndex !== indexName/);
  assert.match(body, /timeframeMinutes !== 5/);
  const feedStart = script.indexOf("async function refreshSelectedIndexFutureCandles()");
  const feedEnd = script.indexOf("async function refreshHeavyweights()", feedStart);
  const feed = script.slice(feedStart, feedEnd);
  assert.match(feed, /api\/index-futures-candles\?index=/);
  assert.match(feed, /payload\?\.index !== selectedIndex/);
  assert.match(feed, /futureIndex = selectedIndex/);
});

test("all six index coverage cards select the main chart and stay in sync with the dropdown", () => {
  const html = fs.readFileSync("index.html", "utf8");
  const indexes = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"];
  for (const index of indexes) {
    assert.match(html, new RegExp('data-chart-index="' + index + '"'));
    assert.match(html, new RegExp('aria-label="Open ' + index + ' chart"'));
  }
  const syncStart = script.indexOf("function syncSelectedIndexUI()");
  const syncEnd = script.indexOf("function setDashboardStatus", syncStart);
  assert.ok(syncStart >= 0 && syncEnd > syncStart);
  const sync = script.slice(syncStart, syncEnd);
  assert.match(sync, /selector\.value = indexName/);
  assert.match(sync, /card\.dataset\.chartIndex === indexName/);
  assert.match(script, /indexBoard\?\.addEventListener\("click"/);
  assert.match(script, /indexBoard\?\.addEventListener\("keydown"/);
  assert.match(script, /changeIndex\(card\.dataset\.chartIndex\)/);
});

test("changing index reloads chart context but preserves the shared six-index WebSocket", () => {
  const start = script.indexOf("function changeIndex(value)");
  const end = script.indexOf("/* BUTTONS */", start);
  const body = script.slice(start, end);
  assert.ok(body.includes('$("indexPrice").textContent = "--"'));
  assert.match(body, /stopIntradayLivePolling\(\)/);
  assert.match(body, /shared six-index WebSocket/);
  assert.match(body, /lastWsTickAt = 0/);
  assert.doesNotMatch(body, /liveWs = null/);
  assert.doesNotMatch(body, /oldSocket\.close/);
  assert.doesNotMatch(body, /lastWsMessageAt = 0/);
});


test("main option-chain panel loads selected index OI/PCR and keeps automated entries NIFTY-only", () => {
  const start = script.indexOf("async function refreshOptionChain()");
  const end = script.indexOf("function switchToLive()", start);
  const body = script.slice(start, end);
  assert.match(body, /api\/index-option-chain\?index=/);
  assert.match(body, /payload\.index !== selectedIndex/);
  assert.match(body, /const nextSnapshot = \{\s*index: selectedIndex/);
  assert.match(body, /optionChainSnapshot = partialData \? null : nextSnapshot/);
  assert.match(body, /selectedIndex === "NIFTY" && timeframeMinutes === 5/);
  assert.match(body, /SIGNAL ENGINE NOT ENABLED/);
});

test("paper position locks its own NIFTY index and 5-minute monitoring context", () => {
  assert.match(script, /activePaperTrade = \{\s*index: "NIFTY"/);
  assert.match(script, /position\.index = position\.index \|\| "NIFTY"/);
  const timeStart = script.indexOf("function changeTimeframe(value)");
  const indexStart = script.indexOf("function changeIndex(value)", timeStart);
  const timeframeBody = script.slice(timeStart, indexStart);
  assert.match(timeframeBody, /activePaperTrade && nextTimeframe !== 5/);
  const liveStart = script.indexOf("function switchToLive()");
  const timeStart2 = script.indexOf("function changeTimeframe(value)", liveStart);
  const liveBody = script.slice(liveStart, timeStart2);
  assert.match(liveBody, /indexName = activePaperTrade\.index \|\| "NIFTY"/);
  assert.match(liveBody, /timeframeMinutes = 5/);
});

test("daily percentage change uses a prior session close and is not based on oldest candle in chart window", () => {
  assert.match(script, /function previousSessionClose\(rows\)/);
  assert.match(script, /startPrice = previousSessionClose\(unique\) \|\| 0/);
  assert.match(script, /PREVIOUS CLOSE NOT AVAILABLE/);
});


test("selected expiry remains visible but paper setup still requires a second verified expiry", () => {
  const start = script.indexOf("async function refreshOptionChain()");
  const end = script.indexOf("function switchToLive()", start);
  const body = script.slice(start, end);
  assert.match(body, /if \(!primary\.ready\) throw new Error\(primary\.reason \|\| "No verified live option expiry/);
  assert.match(body, /const available = \[primary\]/);
  assert.match(body, /if \(comparison\.ready && comparison\.expiry !== primaryExpiry\) available\.push\(comparison\)/);
  assert.match(body, /expiryCoverageReady = comparedExpiries\.length >= 2/);
  assert.match(body, /LIVE • " \+ primaryExpiry \+ " • SINGLE EXPIRY/);
  assert.match(body, /updateOptionExpiryPicker\(selectedIndex, expiryOptions, primaryExpiry\)/);
});

test("Market Overview uses independent full-session 5-minute candles when chart timeframe is lower", () => {
  assert.match(script, /async function refreshSelectedIndexOverviewCandles\(selectedIndex = indexName\)/);
  assert.match(script, /new URLSearchParams\(\{ index: selectedIndex, interval: "5" \}\)/);
  assert.match(script, /marketOverviewCandles = rows/);
  const start = script.indexOf("function updateMarket(x)");
  const end = script.indexOf("function showNoLiveData()", start);
  const body = script.slice(start, end);
  assert.match(body, /marketOverviewIndex === indexName \? marketOverviewCandles : \[\]/);
  assert.match(body, /istSessionDate\(row\.timestamp\) === overviewDate/);
  assert.ok(body.includes('$("dayHigh").textContent = highLowCandles.length'));
});

test("session high and low remain unavailable instead of using a partial lower-timeframe chart window", () => {
  const start = script.indexOf("function updateMarket(x)");
  const end = script.indexOf("function showNoLiveData()", start);
  const body = script.slice(start, end);
  assert.match(body, /highLowCandles\.length\s*\?\s*money/);
  assert.match(body, /highLowCandles\.length\s*\?\s*money[\s\S]*?: "--"/);
});


test("stale spot candles cannot be treated as live when exchange is open", () => {
  assert.ok(script.includes("function validateLatestCandleFreshness(rows, interval"));
  const start = script.indexOf("async function refreshLiveCandles()");
  const end = script.indexOf("// WebSocket V3 supplies", start);
  const body = script.slice(start, end);
  assert.ok(body.includes("isIndianMarketSession() && !validateLatestCandleFreshness(unique, selectedInterval).valid"));
  assert.ok(body.includes("LATEST \" + selectedIndex + \" \" + selectedInterval + \"-MIN CANDLE STALE"));
});

test("live market-data requests have explicit abort timeouts", () => {
  assert.ok(script.includes("function liveRequestOptions(timeoutMs = 15000)"));
  assert.ok(script.includes("AbortSignal.timeout(timeoutMs)"));
  assert.ok(script.includes("liveRequestOptions(18000)"));
});

test("unfinished futures candles are excluded from cumulative VWAP", () => {
  const start = script.indexOf("function futureVolumeMetrics()");
  const end = script.indexOf("function indicators(", start);
  const body = script.slice(start, end);
  assert.ok(body.includes("!marketOpen || rowTime < activeBucketTime"));
});

test("non-5-minute chart bias is descriptive and cannot enable the primary signal engine", () => {
  const start = script.indexOf("function updateMarket(x)");
  const end = script.indexOf("function showNoLiveData()", start);
  const body = script.slice(start, end);
  assert.ok(body.includes("timeframeMinutes !== 5 || Number.isFinite(bias.vwap)"));
  assert.ok(body.includes("timeframeMinutes !== 5 || liveClose > bias.vwap"));
  const signalStart = script.indexOf("function updateLiveAnalysis()");
  const signalEnd = script.indexOf("// The live strategy only accepts", signalStart);
  const signalBody = script.slice(signalStart, signalEnd > signalStart ? signalEnd : signalStart + 1500);
  assert.ok(signalBody.includes('indexName !== "NIFTY" || timeframeMinutes !== 5'));
});

test("option paper exits require a fresh verified exchange state", () => {
  const start = script.indexOf("// An option bid alone is not enough to claim an exit");
  const end = script.indexOf("// Monitor an existing paper position", start);
  const body = script.slice(start, end);
  assert.ok(body.indexOf("if (!hasFreshUpstoxMarketStatus())") >= 0);
  assert.ok(body.indexOf("if (upstoxMarketStatus.open === false)") >
    body.indexOf("if (!hasFreshUpstoxMarketStatus())"));
  assert.ok(body.includes("finalCompletedSessionCandle"));
});


test("NIFTY heavyweight breadth responses cannot overwrite another selected index", () => {
  const start = script.indexOf("async function refreshHeavyweights()");
  const end = script.indexOf("async function refreshOptionChain()", start);
  const body = script.slice(start, end);
  assert.ok(body.includes('indexName !== "NIFTY"'));
  assert.ok(body.includes("const selectedIndex = indexName"));
  assert.ok(body.includes("indexName !== selectedIndex"));
  assert.ok(body.includes("payload.index !== \"NIFTY\""));
});

test("selected-index chart polling uses one exact index and timeframe for the full request lifecycle", () => {
  const start = script.indexOf("async function refreshLiveCandles()");
  const end = script.indexOf("// WebSocket V3 supplies", start);
  const body = script.slice(start, end);
  assert.ok(body.includes("const selectedIndex = indexName"));
  assert.ok(body.includes("const selectedInterval = timeframeMinutes"));
  assert.ok(body.includes("indexName !== selectedIndex || timeframeMinutes !== selectedInterval"));
  assert.ok(body.includes("payload.index !== selectedIndex"));
  assert.ok(body.includes("payload.interval) !== selectedInterval"));
});


test("live candle countdown follows selected interval and the selected exchange session close", () => {
  const start = script.indexOf("function updateCandleCountdown()");
  const end = script.indexOf("/* CHART FULL SCREEN */", start);
  const body = script.slice(start, end);
  assert.ok(body.includes("hasFreshUpstoxMarketStatus()"));
  assert.ok(body.includes("currentSelectedCandleBucket(now, timeframeMinutes)"));
  assert.ok(body.includes("bucket.getTime() + timeframeMinutes * 60000"));
  assert.ok(body.includes("Math.min(") && body.includes("sessionEnd"));
  assert.ok(body.includes('timeframeMinutes + "M"'));
});


test("main NIFTY paper entries require verified official contract lot size", () => {
  assert.ok(script.includes("lotSize: selectedOption.lotSize"));
  const start = script.indexOf("function updateLiveAnalysis()");
  const end = script.indexOf("/* EDUCATIONAL SIGNAL */", start);
  const body = script.slice(start, end);
  assert.ok(body.includes("Number.isInteger(Number(selection.contract?.lotSize))"));
  assert.ok(body.includes("OFFICIAL_OPTION_LOT_SIZE_NOT_READY"));
});

test("paper entry-candle lock survives closing a position and reloading the page", () => {
  const persistStart = script.indexOf("function persistPaperState()");
  const persistEnd = script.indexOf("function recordPaperTrade(", persistStart);
  const persistBody = script.slice(persistStart, persistEnd);
  assert.match(persistBody, /activePaperTrade: activePaperTrade \|\| null/);
  assert.match(persistBody, /lastPaperEntryCandleTime/);
  assert.doesNotMatch(persistBody, /localStorage\.removeItem\(PAPER_STATE_KEY\)/);

  const restoreStart = script.indexOf("function restorePaperState()");
  const restoreEnd = script.indexOf("let futureCandleTimer", restoreStart);
  const restoreBody = script.slice(restoreStart, restoreEnd);
  assert.match(restoreBody, /savedLastEntryTime/);
  assert.match(restoreBody, /if \(!position\) return/);
  assert.match(restoreBody, /position\.lastEvaluatedAt \|\| position\.entryTime/);

  const optionExitStart = script.indexOf('if (premiumExit.action === "EXIT" || shouldCloseForUnderlying)');
  const optionExitEnd = script.indexOf("const exitAlert", optionExitStart);
  assert.ok(optionExitStart >= 0 && optionExitEnd > optionExitStart);
  assert.match(script.slice(optionExitStart, optionExitEnd),
    /lastPaperEntryCandleTime = latest\?\.timestamp \|\| closed\.lastEvaluatedAt/);
});

test("selected option lot size is retained in the paper trade journal", () => {
  assert.ok(script.includes("MarketMath.calculateOptionLotPnl(position.entry, exit.exitPrice, position.lotSize, 1)"));
  assert.ok(script.includes('" • " + lots + " LOT • QTY " + quantity'));
  assert.ok(script.includes('" • 1 Lot • Lot Size " + activePaperTrade.lotSize'));
});


test("Paper Trading uses official lot size for one-lot quantity, entry value and gross P&L", () => {
  const start = script.indexOf("function recordPaperTrade(position, exit)");
  const end = script.indexOf("function renderPaperJournal()", start);
  const body = script.slice(start, end);
  assert.ok(body.includes("MarketMath.calculateOptionLotPnl(position.entry, exit.exitPrice, position.lotSize, 1)"));
  assert.ok(body.includes("lotCalculation.quantity"));
  assert.ok(body.includes("lotCalculation.entryValue"));
  assert.ok(body.includes("lotCalculation.grossPnl"));
  assert.ok(script.includes("lots: MarketMath.calculateOptionLotPnl"));
});

test("Paper Journal shows gross one-lot P&L separately from per-unit premium points", () => {
  assert.ok(script.includes('item.grossPnl != null && Number.isFinite(Number(item.grossPnl))'));
  assert.ok(script.includes('grossText'));
  assert.ok(script.includes('grossText];'));
  const start = script.indexOf("function renderPaperJournal()");
  const end = script.indexOf("function restorePaperState()", start);
  const journal = script.slice(start, end);
  assert.ok(journal.includes("cell.colSpan = 6"));
});

test("Paper Journal discloses gross P&L excludes charges and shows unavailable for historical lots not verified", () => {
  const html = fs.readFileSync("index.html", "utf8");
  assert.ok(html.includes("GROSS P&L • 1 LOT"));
  assert.ok(html.includes("brokerage, taxes and slippage are excluded"));
  assert.ok(html.includes("Older trades without verified lot size show"));
  assert.ok(html.includes('colspan="6"'));
});


test("browser alert control clearly states app-closed push is not configured", () => {
  const start = script.indexOf("function updateAlertControl()");
  const end = script.indexOf("function sendMarketNotification", start);
  const body = script.slice(start, end);
  assert.ok(body.includes('state.textContent = alertsEnabled ? "ON • APP" : "OFF"'));
  assert.ok(body.includes("App-closed push alerts are not configured yet."));
  assert.ok(body.includes("while this dashboard is running"));
  assert.ok(!body.includes('state.textContent = alertsEnabled ? "ON" : "OFF"'));
  assert.doesNotMatch(script, /navigator\.serviceWorker\.ready\.then[\s\S]{0,800}pushManager/);
});


test("a selected-index Futures refresh is queued instead of dropped while the previous index request is in flight", () => {
  assert.ok(script.includes("let futureCandleRefreshPending = false"));
  const start = script.indexOf("async function refreshSelectedIndexFutureCandles()");
  const end = script.indexOf("async function refreshHeavyweights()", start);
  const body = script.slice(start, end);
  assert.ok(body.includes("if (futureCandleInFlight)"));
  assert.ok(body.includes("futureCandleRefreshPending = true"));
  assert.ok(body.includes("queueMicrotask(() => refreshSelectedIndexFutureCandles())"));
  const changeStart = script.indexOf("function changeIndex(value)");
  const changeEnd = script.indexOf("/* BUTTONS */", changeStart);
  const changeBody = script.slice(changeStart, changeEnd);
  assert.ok(changeBody.includes("futureCandleRefreshPending = false"));
});


test("changing chart timeframe immediately refreshes or clears selected-index Futures status", () => {
  const start = script.indexOf("function changeTimeframe(value)");
  const end = script.indexOf("/* INDEX CHANGE */", start);
  const body = script.slice(start, end);
  assert.ok(body.includes("refreshSelectedIndexFutureCandles()"));
  const futureStart = script.indexOf("async function refreshSelectedIndexFutureCandles()");
  const futureEnd = script.indexOf("async function refreshHeavyweights()", futureStart);
  const futureBody = script.slice(futureStart, futureEnd);
  assert.ok(futureBody.includes('futureFeedError = "SELECT 5-MIN FOR FUTURES VWAP"'));
});


test("selected-index live spot candles and Market Overview exclude bars outside regular IST cash hours", () => {
  const start = script.indexOf("async function refreshLiveCandles()");
  const end = script.indexOf("// WebSocket V3 supplies", start);
  const body = script.slice(start, end);
  assert.ok(body.includes("window.MultiIndexScanner?.isRegularCashSessionCandle"));
  assert.ok(body.includes("sessionFilter(c.timestamp, selectedInterval)"));

  const overviewStart = script.indexOf("async function refreshSelectedIndexOverviewCandles");
  const overviewEnd = script.indexOf("async function refreshLiveCandles()", overviewStart);
  const overview = script.slice(overviewStart, overviewEnd);
  assert.ok(overview.includes("sessionFilter(row.timestamp, 5)"));
});

test("main Futures VWAP and spot-basis pairing require regular-session 5-minute candles", () => {
  const start = script.indexOf("function futureVolumeMetrics()");
  const end = script.indexOf("function indicators(", start);
  const body = script.slice(start, end);
  assert.ok(body.includes("sessionFilter(latestFuture.timestamp, 5)"));
  assert.ok(body.includes("sessionFilter(latestSpot.timestamp, 5)"));
  assert.ok(body.includes("sessionFilter(futureCandles[i].timestamp, 5)"));
  assert.ok(body.includes("sessionFilter(row.timestamp, 5)"));
  assert.ok(body.includes("istSessionDate(row.timestamp) === sessionDate"));
});


test("changing index clears previous index's option candidate and signal before loading new candles", () => {
  const start = script.indexOf("function changeIndex(value)");
  const end = script.indexOf("/* BUTTONS */", start);
  const body = script.slice(start, end);
  assert.ok(body.includes('renderOptionBuyerCandidate(null, "WAIT • " + indexName + " DATA LOADING"'));
  assert.ok(body.includes('$("mainEvent").textContent = "LIVE ANALYSIS • WAIT"'));
  assert.ok(body.includes('$("mainMessage").textContent = "NO ENTRY • " + indexName + " DATA LOADING"'));
  assert.ok(body.includes("Previous index signals and option candidates were cleared."));
  assert.ok(body.indexOf("renderOptionBuyerCandidate(null") < body.indexOf("refreshLiveCandles()"));
});

test("changing timeframe clears previous option candidate and immediately refreshes its matching feeds", () => {
  const start = script.indexOf("function changeTimeframe(value)");
  const end = script.indexOf("/* INDEX CHANGE */", start);
  const body = script.slice(start, end);
  assert.ok(body.includes("liveAnalysisResult = null"));
  assert.ok(body.includes("renderOptionBuyerCandidate(null"));
  assert.ok(body.includes("refreshLiveCandles()"));
  assert.ok(body.includes("refreshSelectedIndexFutureCandles()"));
  assert.ok(body.includes("refreshOptionChain()"), "all selected indexes and timeframes refresh their option chain");
});


test("live daily percentage uses the same Upstox quote previous close as the selected index LTP", () => {
  assert.ok(script.includes("let marketOverviewPreviousClose = null"));
  const headerStart = script.indexOf("function renderIndexPriceHeader()");
  const headerEnd = script.indexOf("function updateMarket(", headerStart);
  const header = script.slice(headerStart, headerEnd);
  assert.ok(header.includes("AITradeGetIndexDisplaySnapshot"));
  assert.ok(header.includes("displaySnapshot?.previousClose"));
  assert.ok(header.includes("ch / dailyReferenceClose * 100"));
  assert.ok(header.includes("PREVIOUS CLOSE NOT AVAILABLE"));

  const selectorStart = script.indexOf("window.AITradeGetIndexDisplaySnapshot =");
  const selectorEnd = script.indexOf("\n};", selectorStart);
  const selector = script.slice(selectorStart, selectorEnd);
  assert.ok(selector.includes("marketClosed"));
  assert.ok(selector.includes("official?.previousClose"));
  assert.ok(selector.includes("age > 15000"));

  const overviewStart = script.indexOf("async function refreshSelectedIndexOverviewCandles");
  const overviewEnd = script.indexOf("async function refreshLiveCandles()", overviewStart);
  const overview = script.slice(overviewStart, overviewEnd);
  assert.ok(overview.includes('new URLSearchParams({ index: selectedIndex, interval: "5" })'));
  assert.ok(overview.includes("marketOverviewPreviousClose = previousSessionClose(rows) || 0"),
    "verified candle reference remains available for the post-close official-close comparison");
});

test("daily percentage stays unavailable when the selected index 5-minute reference fails", () => {
  const overviewStart = script.indexOf("async function refreshSelectedIndexOverviewCandles");
  const overviewEnd = script.indexOf("async function refreshLiveCandles()", overviewStart);
  const overview = script.slice(overviewStart, overviewEnd);
  assert.ok(overview.includes("marketOverviewPreviousClose = null"));
  assert.ok(overview.includes('$("indexChange").textContent = "PREVIOUS CLOSE NOT AVAILABLE"'));
  assert.ok(overview.includes('$("dayChange").textContent = "--"'));
});


test("server-side feed relay keeps Upstox credentials off the browser and uses SQLite Durable Objects", () => {
  const worker = fs.readFileSync("cloudflare/worker.js", "utf8");
  const config = fs.readFileSync("cloudflare/wrangler.toml", "utf8");
  const start = script.indexOf("async function connectUpstoxWebSocket()");
  const end = script.indexOf("function setCoverageCard", start);
  const connect = script.slice(start, end);
  assert.match(worker, /export class MarketFeedRelay/);
  assert.match(worker, /\/api\/market-feed\/socket/);
  assert.match(worker, /MARKET_FEED_RELAY/);
  assert.match(worker, /api\.upstox\.com\/v3\/feed\/market-data-feed\/authorize/);
  assert.match(worker, /new WebSocket\(socketUrl\)/);
  assert.match(worker, /14 \* 60 \* 1000/);
  assert.match(worker, /Date\.now\(\) \+ 60000/);
  assert.match(worker, /MARKET_FEED_SESSION_LEASE_MS = 8 \* 60 \* 60 \* 1000/);
  assert.match(worker, /this.feedLeaseUntil = Date.now\(\) \+ MARKET_FEED_SESSION_LEASE_MS/);
  assert.match(worker, /if \(!hasClients && !leaseActive\)/);
  assert.match(worker, /this.state.getWebSockets\(\).length \|\| this.feedLeaseUntil > Date.now\(\)/);
  assert.match(worker, /const recycleAt = this\.upstreamConnectedAt/);
  assert.match(worker, /await this\.state\.storage\.setAlarm\(Math\.max\(Date\.now\(\) \+ 1000, recycleAt\)\)/);

  assert.match(config, /name = "MARKET_FEED_RELAY"/);
  assert.match(config, /\[exports\.MarketFeedRelay\]/);
  assert.match(config, /storage = "sqlite"/);
  assert.match(connect, /\/api\/market-feed\/socket/);
  assert.doesNotMatch(connect, /\/api\/market-feed\/authorize/);
  assert.doesNotMatch(connect, /authorizedRedirectUri/);
});


test("six-index live stream uses lightweight LTPC mode instead of unnecessary full depth payloads", () => {
  const subscribeStart = script.indexOf("function subscribeAvailableIndexFeeds");
  const subscribeEnd = script.indexOf("function setCoverageCard", subscribeStart);
  const subscribeBody = script.slice(subscribeStart, subscribeEnd);
  assert.match(subscribeBody, /mode: "ltpc"/);
  assert.doesNotMatch(subscribeBody, /mode: "full"/);
  const worker = fs.readFileSync("cloudflare/worker.js", "utf8");
  const relayStart = worker.indexOf("async webSocketMessage");
  const relayEnd = worker.indexOf("async webSocketClose", relayStart);
  const relayBody = worker.slice(relayStart, relayEnd);
  assert.match(relayBody, /data\?\.mode !== "ltpc"/);
  const sendStart = worker.indexOf("sendSubscription(keys)");
  const sendEnd = worker.indexOf("async ensureUpstream", sendStart);
  assert.match(worker.slice(sendStart, sendEnd), /mode: "ltpc"/);
});


test("all selected index cards receive the same live tick label, not a NIFTY-only special case", () => {
  const start = script.indexOf("function updateFromWebSocketTick(");
  const end = script.indexOf("async function connectUpstoxWebSocket(", start);
  const body = script.slice(start, end);
  assert.match(body, /setCoverageCard\(feedIndex, ltp, "WEBSOCKET V3 • LIVE TICK"\)/);
  assert.doesNotMatch(body, /feedIndex === "NIFTY"/);
});

test("selected instrument changes reuse an already-open multi-index socket", () => {
  const start = script.indexOf("function changeIndex(value)");
  const end = script.indexOf("/* BUTTONS */", start);
  const body = script.slice(start, end);
  assert.match(body, /subscribeAvailableIndexFeeds\(liveWs\)/);
  assert.match(script, /if \(!liveWs \|\| \(liveWs\.readyState !== WebSocket\.OPEN && liveWs\.readyState !== WebSocket\.CONNECTING\)\) \{\s*connectUpstoxWebSocket\(\)/);
});


test("selected chart fallback is not blocked by another index tick in the same packet", () => {
  assert.match(script, /selectedKeyIsInOverview = Object\.entries\(coverageInstrumentKeys\)/);
  assert.match(script, /if \(activeInstrumentKey && !selectedKeyIsInOverview && feeds\[activeInstrumentKey\]\)/);
});


test("tab return recovery refreshes Upstox status before deciding whether live market is open", () => {
  const start = script.indexOf("async function resumeLiveFeedsAfterTabReturn(");
  const end = script.indexOf("/* CANDLE COUNTDOWN", start);
  const body = script.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(body.indexOf("await refreshUpstoxMarketStatus()") >= 0);
  assert.ok(body.indexOf("await refreshUpstoxMarketStatus()") < body.indexOf("if (upstoxMarketStatus.open !== true) return"));
  assert.doesNotMatch(body, /if \(!isIndianMarketSession\(new Date\(\)\)\) return/);
  assert.match(body, /window\.addEventListener\("focus"/);
  assert.match(body, /window\.addEventListener\("pageshow"/);
  assert.match(body, /document\.addEventListener\("resume"/);
  assert.match(body, /window\.addEventListener\("online"/);
});

test("tab return recovery explicitly replaces stale OPEN sockets instead of trusting readyState", () => {
  const start = script.indexOf("async function resumeLiveFeedsAfterTabReturn(");
  const end = script.indexOf("/* CANDLE COUNTDOWN", start);
  const body = script.slice(start, end);
  assert.ok(body.includes("const activityAt = lastAnyIndexTickAt || lastWsConnectionAt"));
  assert.doesNotMatch(body, /activityAt\s*=\s*Math\.max\([^)]*lastWsMessageAt/);
  assert.ok(body.includes("Control/heartbeat messages must not mask a stalled price feed"));
  assert.match(body, /const staleSocket = socket &&/);
  assert.match(body, /liveWs = null/);
  assert.match(body, /socket\.close\(4000, "BACKGROUND_TAB_RESUME"\)/);
  assert.match(body, /socketState === WebSocket\.CONNECTING && liveWsConnectStartedAt > 0[\s\S]*?now - liveWsConnectStartedAt > 20000/);
  assert.doesNotMatch(body, /socketState === WebSocket\.CONNECTING && lastWsConnectionAt/);
  assert.match(body, /await Promise\.all\(\[[\s\S]*?refreshAllIndexLiveQuotes\(\)[\s\S]*?refreshLiveCandles\(\)/);
  assert.match(body, /startIntradayLivePolling\(\)/);
});


test("browser WebSocket CONNECTING handshake has a bounded timeout and recovers", () => {
  assert.match(script, /let liveWsHandshakeTimer = null/);
  assert.match(script, /let liveWsConnectStartedAt = 0/);
  const start = script.indexOf("async function connectUpstoxWebSocket()");
  const end = script.indexOf("async function refreshSelectedIndexOverviewCandles", start);
  const body = script.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(body, /liveWsConnectStartedAt = Date\.now\(\)/);
  assert.match(body, /setTimeout\([\s\S]*?socket\.readyState !== WebSocket\.CONNECTING[\s\S]*?20000\)/);
  assert.match(body, /BROWSER_HANDSHAKE_TIMEOUT/);
  assert.match(body, /socket\.onopen = \(\) => \{[\s\S]*?clearTimeout\(liveWsHandshakeTimer\)/);
  assert.match(body, /socket\.onclose = event => \{[\s\S]*?clearTimeout\(liveWsHandshakeTimer\)/);
});


test("switching to Demo clears live option-chain data and disables the expiry picker", () => {
  const start = script.indexOf("function switchToDemo()");
  const end = script.indexOf("function switchToLive()", start);
  const body = script.slice(start, end);
  assert.match(body, /optionExpirySelect/);
  assert.match(body, /expiryPicker\.disabled = true/);
  assert.match(body, /LIVE OPTION CHAIN • NOT AVAILABLE IN DEMO/);
  assert.match(body, /optionChainRows/);
  assert.match(body, /LIVE OPTION CHAIN IS AVAILABLE IN LIVE MODE ONLY/);
});


test("selected CE and PE option LTP values subscribe to the shared Upstox LTPC WebSocket", () => {
  const subscribeStart = script.indexOf("function subscribeOptionChainFeeds(");
  const subscribeEnd = script.indexOf("function setCoverageCard", subscribeStart);
  const subscribeBody = script.slice(subscribeStart, subscribeEnd);
  assert.ok(subscribeStart >= 0 && subscribeEnd > subscribeStart);
  assert.ok(subscribeBody.includes("optionChainSnapshot?.contractRows"));
  assert.ok(subscribeBody.includes("NSE|BSE"));
  assert.ok(subscribeBody.includes('data: { mode: "ltpc", instrumentKeys: batch }'));
  assert.ok(subscribeBody.includes("missing.slice(offset, offset + 250)"));
  assert.match(script, /subscribeOptionChainFeeds\(socket\)/);
  assert.match(script, /subscribeOptionChainFeeds\(\);/);
  assert.match(script, /updateOptionChainLivePrice\(instrumentKey, ltpc\)/);
  assert.match(script, /optionChainLiveSides\.has\(instrumentKey\)/);
  assert.match(script, /optionChainLiveCells = new Map\(\)/);
  assert.match(script, /setInterval\(refreshOptionChain, 60000\)/);
});

test("live option LTP ticks update only their own CE or PE cells and reject stale ticks", () => {
  const start = script.indexOf("function updateOptionChainLivePrice(");
  const end = script.indexOf("function renderOptionChainRows(", start);
  const body = script.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(body.includes("optionChainLiveSides.get(instrumentKey)"));
  assert.ok(body.includes("tickAge > 30000 || tickAge < -30000"));
  assert.ok(body.includes("cells.ltp.textContent = optionChainPrice(ltp)"));
  assert.ok(body.includes("cells.change.textContent = optionChainChange(side)"));
  assert.doesNotMatch(body, /renderOptionChainRows\(/);
});

test("server relay accepts bounded NSE and BSE option LTPC subscriptions within documented feed capacity", () => {
  const worker = fs.readFileSync("cloudflare/worker.js", "utf8");
  const relayStart = worker.indexOf("async webSocketMessage(_socket, message)");
  const relayEnd = worker.indexOf("async scheduleFeedMaintenance()", relayStart);
  const relayBody = worker.slice(relayStart, relayEnd);
  assert.ok(worker.includes("MARKET_FEED_MAX_LTPC_INSTRUMENTS = 5000"));
  assert.ok(worker.includes("MARKET_FEED_SUBSCRIPTION_BATCH_SIZE = 250"));
  assert.ok(relayBody.includes("NSE|BSE"));
  assert.ok(relayBody.includes("_FO\\|[A-Za-z0-9 _.-]{2,100}"));
  assert.ok(relayBody.includes("merged.length > MARKET_FEED_MAX_LTPC_INSTRUMENTS"));
  const sendStart = worker.indexOf("sendSubscription(keys)");
  const sendEnd = worker.indexOf("async ensureUpstream", sendStart);
  const sendBody = worker.slice(sendStart, sendEnd);
  assert.ok(sendBody.includes("missing.slice(offset, offset + MARKET_FEED_SUBSCRIPTION_BATCH_SIZE)"));
});


test("six-index REST quote polling is a slow recovery fallback behind fresh WebSocket ticks", () => {
  assert.match(script, /coverageQuoteTimer = setInterval\(refreshAllIndexLiveQuotes, 30000\)/);
  assert.match(script, /const allIndexesFresh = Object\.keys\(COVERAGE_INDEXES\)\.every/);
  assert.match(script, /if \(allIndexesFresh\) return/);
  assert.match(script, /coverageLastUpdated\[index\]/);
  assert.match(script, /payload\.open && Object\.keys\(coverageInstrumentKeys\)\.length/);
});

test("WebSocket index ticks batch chart canvas redraws to one animation frame", () => {
  assert.match(script, /function scheduleChartDraw\(\) \{[\s\S]*?requestAnimationFrame\([\s\S]*?drawChart\(\)/);
  const start = script.indexOf("function updateFromWebSocketTick(");
  const end = script.indexOf("async function connectUpstoxWebSocket(", start);
  const body = script.slice(start, end);
  assert.match(body, /scheduleChartDraw\(\)/);
  assert.doesNotMatch(body, /\n\s*drawChart\(\);/);
});


test("protobuf decoder CDN is lazy-loaded only when the live WebSocket is about to connect", () => {
  const html = fs.readFileSync("index.html", "utf8");
  assert.doesNotMatch(html, /<script\s+defer\s+src="https:\/\/cdn\.jsdelivr\.net\/npm\/protobufjs/);
  assert.match(script, /function ensureProtobufLibrary\(\)/);
  assert.match(script, /script\.async = true/);
  const start = script.indexOf("async function connectUpstoxWebSocket()");
  const end = script.indexOf("async function refreshSelectedIndexOverviewCandles", start);
  const body = script.slice(start, end);
  assert.ok(body.indexOf("await ensureProtobufLibrary()") >= 0);
  assert.ok(body.indexOf("await ensureProtobufLibrary()") < body.indexOf("new WebSocket(relayUrl.toString())"));
});

test("large option-chain table is rendered only when the dashboard index detail is visible", () => {
  assert.match(script, /function isOptionChainPanelVisible\(\)/);
  assert.match(script, /window\.AITradeDashboardLayoutReady !== true/);
  assert.match(script, /function renderOptionChainSnapshotIfVisible\(\)/);
  assert.match(script, /if \(isOptionChainPanelVisible\(\)\) renderOptionChainRows\(rows, spot\)/);
  assert.match(script, /window\.AITradeRenderOptionChain = renderOptionChainSnapshotIfVisible/);
});

test("chart canvas does not paint during the Market Overview first render", () => {
  const start = script.indexOf("function drawChart()");
  const end = script.indexOf("function renderChartOhlc", start);
  const body = script.slice(start, end);
  assert.match(body, /const dashboardDetail = \$\("dashboardIndexDetail"\)/);
  assert.match(body, /if \(!dashboardDetail \|\| dashboardDetail\.hidden\) return/);
});


test("dashboard close prices require fresh official Upstox daily OHLC and confirmed exchange close", () => {
  assert.match(script, /function refreshOfficialIndexCloses\(force = false\)/);
  assert.match(script, /\/api\/index-official-closes/);
  assert.match(script, /window\.AITradeGetOfficialIndexClose = index =>/);
  assert.match(script, /!\["NORMAL_CLOSE", "CLOSING_END"\]\.includes\(market\?\.status\)/);
  assert.match(script, /age > 120000/);
  assert.match(script, /refreshOfficialIndexCloses\(\);/);
});

test("Dashboard never labels a historical five-minute candle close as the index close", () => {
  const layout = fs.readFileSync("dashboard-layout.js", "utf8");
  assert.match(layout, /window\.AITradeGetOfficialIndexClose\?\.\(index\)/);
  assert.match(layout, /"OFFICIAL CLOSE"/);
  assert.match(layout, /"CLOSE UNAVAILABLE"/);
  assert.doesNotMatch(layout, /latestHistoricalClose/);
});
