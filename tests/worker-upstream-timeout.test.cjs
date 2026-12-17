"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const worker = fs.readFileSync("cloudflare/worker.js", "utf8");

test("external Worker fetches use AbortSignal-based timeouts", () => {
  const start = worker.indexOf("async function fetchUpstream(input, init = {}, timeoutMs = 15000)");
  const end = worker.indexOf("function istDateString", start);
  assert.ok(start >= 0 && end > start, "bounded fetch helper must be defined before market routes");
  const helper = worker.slice(start, end);
  assert.ok(helper.includes("AbortSignal.timeout(timeoutMs)"));
  assert.ok(helper.includes("const response = await fetch(input, signal ? { ...init, signal } : init)"));
});

test("Upstox authorization, status, instrument master, breadth and option-chain calls use the bounded fetch helper", () => {
  assert.ok(worker.includes("await fetchUpstream(\n        \"https://assets.upstox.com/market-quote/instruments/exchange/\""));
  assert.ok(worker.includes("await fetchUpstream(\"https://api.upstox.com/v2/market/status/\""));
  assert.ok(worker.includes("await fetchUpstream(\"https://api.upstox.com/v3/feed/market-data-feed/authorize\""));
  assert.ok(worker.includes("await fetchUpstream(source.url"));
  assert.ok(worker.includes("await fetchUpstream(quoteUrl.toString()"));
  assert.ok(worker.includes("await fetchUpstream(upstreamUrl.toString()"));
});

test("all historical and intraday candle endpoint pairs use bounded fetch calls", () => {
  assert.ok(!worker.includes("fetch(historicalUrl,"));
  assert.ok(!worker.includes("fetch(intradayUrl,"));
  assert.ok((worker.match(/fetchHistoricalCandleCached\(historicalUrl,/g) || []).length >= 4);
  assert.ok((worker.split("fetchUpstream(historicalUrl,").length - 1) >= 1);
  assert.ok((worker.split("fetchUpstream(intradayUrl,").length - 1) + worker.split("fetchIntradayCandleCached(intradayUrl,").length - 1) >= 5);
  assert.ok(worker.includes("async function fetchHistoricalCandleCached(input, init = {}, timeoutMs = 15000)"));
});


test("Worker pauses Upstox upstream calls after a 429 and maps candle failures to HTTP 429", () => {
  assert.ok(worker.includes("let upstreamRateLimitUntil = 0"));
  assert.ok(worker.includes("if (upstreamRateLimitUntil > Date.now()) return makeUpstreamRateLimitResponse()"));
  assert.ok(worker.includes("if (response.status === 429)"));
  assert.ok(worker.includes("function makeUpstreamRateLimitResponse()"));
  assert.ok(worker.includes("rateLimited ? 429 : 502"));
  assert.ok(worker.includes("Retry-After"));
});

test("Upstox rate-limit cooldown does not block GitHub static assets or independent sources", () => {
  assert.ok(worker.includes("function isUpstoxApiRequest(input)"));
  assert.ok(worker.includes('new URL(requestUrl).hostname === "api.upstox.com"'));
  assert.ok(worker.includes("if (isUpstoxApi && upstreamRateLimitUntil > Date.now())"));
  assert.ok(worker.includes("if (isUpstoxApi && response.status === 429)"));
  assert.ok(worker.includes("const asset = await fetchUpstream(new Request(assetUrl.toString()"));
});

test("historical Upstox candle responses are cached while intraday responses remain fresh", () => {
  assert.ok(worker.includes("function fetchHistoricalCandleCached(input, init = {}, timeoutMs = 15000)"));
  assert.ok(worker.includes('headers.set("Cache-Control", "public, max-age=900")'));
  assert.ok(worker.includes("fetchIntradayCandleCached(intradayUrl, { headers: authHeaders })"));
  assert.ok(worker.includes('headers.set("Cache-Control", "public, max-age=15")'));
});
