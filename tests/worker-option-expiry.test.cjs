"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const worker = fs.readFileSync("cloudflare/worker.js", "utf8");

test("every private health and market-data route is behind the signed-session gate", () => {
  const gate = worker.indexOf("const authenticated = await hasValidSession(request, env);");
  const health = worker.indexOf('url.pathname === "/health"', gate);
  const login = worker.indexOf('if (url.pathname === "/api/auth/login")');
  assert.ok(login >= 0 && gate > login, "public login route must be handled before the private gate");
  assert.ok(health > gate, "health and subsequent market-data routes must be behind authentication");
  assert.ok((worker.match(/ordersEnabled: false/g) || []).length >= 2,
    "login and health responses must both declare broker orders disabled");
});

test("multi-index option-chain accepts ISO expiry dates", () => {
  const allowedExpiryFixed = "far_month|\\d{4}-\\d{2}-\\d{2}";
  const dateCheckFixed = "!/^\\d{4}-\\d{2}-\\d{2}$/.test(expiry)";
  const allowedExpiryDoubleEscaped = "far_month|\\\\d{4}-\\\\d{2}-\\\\d{2}";
  const dateCheckDoubleEscaped = "!/^\\\\d{4}-\\\\d{2}-\\\\d{2}$/.test(expiry)";
  assert.ok(worker.includes(allowedExpiryFixed), "API allowlist must use digit tokens");
  assert.ok(worker.includes(dateCheckFixed), "date selector must recognize YYYY-MM-DD");
  assert.ok(!worker.includes(allowedExpiryDoubleEscaped), "API allowlist must not be double-escaped");
  assert.ok(!worker.includes(dateCheckDoubleEscaped), "date selector must not be double-escaped");

  const expiryPattern = new RegExp("^(current_week|next_week|far_week|current_month|next_month|far_month|\\d{4}-\\d{2}-\\d{2})$");
  assert.equal(expiryPattern.test("2026-12-31"), true);
  assert.equal(expiryPattern.test("current_week"), true);
});

test("NIFTY futures route reuses the cached compact NSE instrument master", () => {
  const routeStart = worker.indexOf('if (url.pathname === "/api/nifty-future-candles")');
  const routeEnd = worker.indexOf('if (url.pathname === "/api/candles")', routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart, "NIFTY futures route must exist");
  const route = worker.slice(routeStart, routeEnd);

  assert.ok(worker.includes('compact-instrument-master-v4-" + exchange'),
    "instrument cache version must invalidate the older compact snapshot");
  assert.ok(worker.includes("underlying_symbol: row.underlying_symbol || null"),
    "compact futures rows must retain their underlying symbol");
  assert.ok(route.includes('loadExchangeInstrumentMaster("NSE")'),
    "NIFTY futures must use the shared cached NSE master");
  assert.ok(route.includes('item?.underlying_symbol === "NIFTY"'),
    "nearest contract resolution must be restricted to NIFTY futures");
  assert.ok(!route.includes("assets.upstox.com/market-quote/instruments/exchange/complete.json.gz"),
    "NIFTY route must not download the full complete master on every refresh");
});
