"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const script = fs.readFileSync("script.js", "utf8");
const publicScript = fs.readFileSync("cloudflare/public/script.js", "utf8");

test("chart header and Market Overview read one shared validated index quote", () => {
  assert.equal(script, publicScript, "Worker-bundled and root dashboard scripts must stay identical");
  const getterStart = script.indexOf("window.AITradeGetIndexPrice =");
  const getterEnd = script.indexOf("\n};", getterStart);
  const getter = script.slice(getterStart, getterEnd);
  assert.ok(getterStart >= 0 && getterEnd > getterStart);
  assert.match(getter, /price: value/);
  assert.match(getter, /previousClose:/);
  assert.match(getter, /receivedAt/);

  const headerStart = script.indexOf("function renderIndexPriceHeader()");
  const headerEnd = script.indexOf("\nfunction updateMarket(", headerStart);
  const header = script.slice(headerStart, headerEnd);
  assert.match(header, /window\.AITradeGetIndexPrice\?\.\(indexName\)/);
  assert.match(header, /hasFreshLiveQuote \? liveQuotePrice/);
  assert.match(header, /Number\(liveQuote\.previousClose\)/);
  assert.match(header, /liveQuoteAge <= 60000/);
  assert.match(header, /WAITING FOR A FRESH UPSTOX INDEX QUOTE/);
  assert.doesNotMatch(header, /hasFreshLiveQuote \? liveQuotePrice : price/);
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
