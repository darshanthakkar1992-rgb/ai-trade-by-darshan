"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const script = fs.readFileSync("script.js", "utf8");

test("Upstox V3 subscription is sent as a binary browser WebSocket frame", () => {
  assert.match(script, /socket\.send\(new TextEncoder\(\)\.encode\(JSON\.stringify\(subscription\)\)\)/);
  assert.match(script, /mode: "full", instrumentKeys: \["NSE_INDEX\|Nifty 50"\]/);
});

test("V3 feed decoder checks the exact NIFTY index key and LTPC payload shapes", () => {
  assert.match(script, /feeds\["NSE_INDEX\|Nifty 50"\]/);
  assert.match(script, /\/nifty\\s\*50\/i/);
  assert.match(script, /feed\?\.ltpc/);
  assert.match(script, /fullFeed\?\.indexFF\?\.ltpc/);
});

test("WebSocket watchdog waits for stale stream activity and records close diagnostics", () => {
  assert.match(script, /Math\.max\(lastWsTickAt, lastWsMessageAt\).*60000/);
  assert.match(script, /socket\.onclose = event =>/);
  assert.match(script, /event\?\.code/);
  assert.match(script, /messages received /);
  assert.match(script, /MARKET CLOSED • WEBSOCKET IDLE/);
});

test("WebSocket does not connect or retry outside the Indian market session", () => {
  assert.match(script, /if \(!isIndianMarketSession\(new Date\(\)\)\) \{\s*\$\("liveConnectionState"\)\.textContent = "MARKET CLOSED/);
  assert.match(script, /if \(!isIndianMarketSession\(new Date\(now\)\)\) \{[\s\S]*?liveWsConnected = false/);
  assert.match(script, /liveWs\.close\(1000, "Market session ended"\)/);
});

test("WebSocket reconnect timer prevents overlapping retry attempts", () => {
  assert.match(script, /if \(liveWsReconnectTimer\) return;[\s\S]*?liveWs\.readyState/);
});


test("intraday Upstox polling starts only after a fresh verified NORMAL_OPEN status", () => {
  assert.match(script, /function startIntradayLivePolling\(\) \{[\s\S]*?!isIndianMarketSession\(\)/);
  assert.match(script, /async function refreshOptionChain\(\) \{[\s\S]*?!isIndianMarketSession\(\)/);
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
  assert.match(script, /const rawResponse = await response\.text\(\);\s*if \(!isLiveMode\) return/);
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
