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
  assert.ok((worker.match(/fetchHistoricalCandleCached\(historicalUrl,/g) || []).length >= 3);
  assert.ok((worker.split("fetchUpstream(historicalUrl,").length - 1) >= 1);
  assert.ok(worker.split("fetchUpstream(intradayUrl,").length - 1 >= 3);
  assert.ok(worker.includes("intradayCandleCacheTtlSeconds(Number(interval))"));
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

test("bundled dashboard assets are served by the Worker after authentication, without a public GitHub Pages fetch", () => {
  assert.ok(worker.includes("function isUpstoxApiRequest(input)"));
  assert.ok(worker.includes('new URL(requestUrl).hostname === "api.upstox.com"'));
  assert.ok(worker.includes("if (upstreamRateLimitUntil > Date.now())"));
  assert.ok(worker.includes("if (response.status === 429)"));
  assert.ok(worker.includes("const asset = await env.ASSETS.fetch(request)"));
  assert.ok(worker.includes('assetHeaders.set("Cache-Control", "private, no-store")'));
  assert.ok(!worker.includes("const asset = await fetchUpstream(new Request(assetUrl.toString()"));
});

test("historical Upstox candle responses retain long caching and intraday cache uses timeframe completion", () => {
  assert.ok(worker.includes("function fetchHistoricalCandleCached(input, init = {}, timeoutMs = 15000)"));
  assert.ok(worker.includes('headers.set("Cache-Control", "public, max-age=900")'));
  assert.ok(worker.includes("async function fetchIntradayCandleCached(input, init = {}, timeoutMs = 15000, cacheTtlSeconds = 15)"));
  assert.ok(worker.includes('headers.set("Cache-Control", "public, max-age=" + safeTtl)'));
  assert.ok(worker.includes("intradayCandleCacheTtlSeconds(Number(interval))"));
});


test("an active eight-hour server-side feed lease retries upstream authorization without browser clients", () => {
  const start = worker.indexOf("async ensureUpstream()");
  const end = worker.indexOf("async alarm()", start);
  assert.ok(start >= 0 && end > start, "feed relay reconnect and alarm handlers must exist");
  const relay = worker.slice(start, end);
  assert.match(relay, /this\.state\.getWebSockets\(\)\.length\s*\|\|\s*this\.feedLeaseUntil\s*>\s*Date\.now\(\)/);
  assert.match(relay, /await this\.state\.storage\.setAlarm\(Date\.now\(\) \+ 60000\)/);
});

test("a valid six-index subscription renews and persists the server-side feed lease", () => {
  const start = worker.indexOf("async webSocketMessage(_socket, message)");
  const end = worker.indexOf("async scheduleFeedMaintenance()", start);
  assert.ok(start >= 0 && end > start, "subscription and maintenance handlers must exist");
  const relay = worker.slice(start, end);
  assert.match(worker, /const MARKET_FEED_SESSION_LEASE_MS = 8 \* 60 \* 60 \* 1000/);
  assert.match(relay, /this\.feedLeaseUntil = Date\.now\(\) \+ MARKET_FEED_SESSION_LEASE_MS/);
  assert.match(relay, /storage\.put\("instrumentKeys", merged\)/);
  assert.match(relay, /storage\.put\("feedLeaseUntil", this\.feedLeaseUntil\)/);
});

test("a stalled outbound WebSocket handshake is recovered by a Durable Object alarm", () => {
  assert.match(worker, /const MARKET_FEED_CONNECT_TIMEOUT_MS = 15000/);
  const start = worker.indexOf("async ensureUpstream()");
  const end = worker.indexOf("async alarm()", start);
  assert.ok(start >= 0 && end > start, "upstream connect and alarm handlers must exist");
  const relay = worker.slice(start, end);
  const watchdog = relay.indexOf("setAlarm(Date.now() + MARKET_FEED_CONNECT_TIMEOUT_MS)");
  const socketCreation = relay.indexOf("new WebSocket(socketUrl)");
  assert.ok(watchdog >= 0 && socketCreation > watchdog,
    "the connect watchdog must be armed before opening the upstream socket");
  assert.match(relay, /upstream\.addEventListener\("open"[\s\S]*?setAlarm\(this\.upstreamConnectedAt \+ 14 \* 60 \* 1000\)/);
  const alarmStart = worker.indexOf("async alarm()");
  const alarmEnd = worker.indexOf("export default", alarmStart);
  const alarm = worker.slice(alarmStart, alarmEnd);
  assert.ok(alarmStart >= 0 && alarmEnd > alarmStart, "Durable Object alarm handler must exist");
  const closeOldSocket = alarm.indexOf("const old = this.upstreamSocket;");
  const detachSocket = alarm.indexOf("this.upstreamSocket = null;", closeOldSocket);
  const reconnect = alarm.indexOf("await this.ensureUpstream()", detachSocket);
  assert.ok(closeOldSocket >= 0 && detachSocket > closeOldSocket && reconnect > detachSocket,
    "the alarm must detach a stalled socket before starting a replacement");
});

test("leased feed maintenance refreshes before the fifteen-minute upstream keepalive limit", () => {
  const start = worker.indexOf("async scheduleFeedMaintenance()");
  const end = worker.indexOf("async webSocketClose()", start);
  assert.ok(start >= 0 && end > start, "feed maintenance handler must exist");
  const maintenance = worker.slice(start, end);
  assert.match(maintenance, /14 \* 60 \* 1000/);
  assert.match(maintenance, /setAlarm\(Math\.max\(Date\.now\(\) \+ 1000, recycleAt\)\)/);
});


test("owner login origin is rejected before the shared production attempt limiter is consulted", () => {
  const start = worker.indexOf('if (url.pathname === "/api/auth/login")');
  const end = worker.indexOf('if (url.pathname === "/api/auth/logout")', start);
  assert.ok(start >= 0 && end > start, "login and logout routes must exist");
  const loginRoute = worker.slice(start, end);
  const originGuard = loginRoute.indexOf("isSameOriginAuthRequest");
  const limiterAccess = loginRoute.indexOf("env.LOGIN_RATE_LIMITER.get");
  assert.ok(originGuard >= 0 && limiterAccess > originGuard,
    "untrusted origins must be rejected before they can consume login attempts");
});


test("official six-index daily-close OHLC requests use the bounded Upstox fetch helper", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-official-closes")');
  const end = worker.indexOf('if (url.pathname === "/api/index-overview")', start);
  assert.ok(start >= 0 && end > start);
  const route = worker.slice(start, end);
  assert.ok(route.includes("fetchUpstream(ohlcUrl.toString()"));
  assert.ok(route.includes("await fetchUpstream(\"https://api.upstox.com/v2/market/status/\" + exchange"));
});


test("concurrent startup routes share one in-flight exchange instrument-master download per exchange", () => {
  assert.match(worker, /const exchangeMasterInFlight = new Map\(\)/);
  assert.match(worker, /const pending = exchangeMasterInFlight\.get\(exchange\)/);
  assert.match(worker, /exchangeMasterInFlight\.set\(exchange, loadPromise\)/);
  assert.match(worker, /exchangeMasterInFlight\.delete\(exchange\)/);
});

test("six-index overview returns the Upstox V3 previous close with each LTP quote", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-overview")');
  const end = worker.indexOf('if (url.pathname !== "/api/ltp")', start);
  assert.ok(start >= 0 && end > start);
  const route = worker.slice(start, end);
  assert.match(route, /const previousClose = Number\(quote\?\.cp\)/);
  assert.match(route, /previousClose: Number\.isFinite\(previousClose\) && previousClose > 0 \? previousClose : null/);
});
