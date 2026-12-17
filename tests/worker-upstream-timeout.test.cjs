"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const worker = fs.readFileSync("cloudflare/worker.js", "utf8");

test("external Worker fetches use AbortSignal-based timeouts", () => {
  const start = worker.indexOf("function fetchUpstream(input, init = {}, timeoutMs = 15000)");
  const end = worker.indexOf("function istDateString", start);
  assert.ok(start >= 0 && end > start, "bounded fetch helper must be defined before market routes");
  const helper = worker.slice(start, end);
  assert.ok(helper.includes("AbortSignal.timeout(timeoutMs)"));
  assert.ok(helper.includes("return fetch(input, signal ? { ...init, signal } : init)"));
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
  assert.ok((worker.match(/fetchUpstream\(historicalUrl,/g) || []).length >= 5);
  assert.ok((worker.match(/fetchUpstream\(intradayUrl,/g) || []).length >= 5);
  assert.ok(worker.includes('fetchUpstream(historicalUrl, { method: "GET", headers: authHeaders })'));
  assert.ok(worker.includes('fetchUpstream(intradayUrl, { method: "GET", headers: authHeaders })'));
});
