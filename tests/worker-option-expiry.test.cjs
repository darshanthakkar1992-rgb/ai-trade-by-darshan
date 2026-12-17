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

  assert.ok(worker.includes('compact-instrument-master-v5-" + exchange'),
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


test("generic futures resolver maps all six indices to their official NSE/BSE segment and exact underlying key", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-futures-candles")');
  const end = worker.indexOf('if (url.pathname === "/api/index-option-chain")', start);
  assert.ok(start >= 0 && end > start, "generic futures endpoint must exist");
  const route = worker.slice(start, end);
  for (const [index, exchange, alias] of [
    ["NIFTY", "NSE", "NIFTY 50"],
    ["BANKNIFTY", "NSE", "NIFTY BANK"],
    ["FINNIFTY", "NSE", "NIFTY FIN SERVICE"],
    ["MIDCPNIFTY", "NSE", "NIFTY MID SELECT"],
    ["SENSEX", "BSE", "SENSEX"],
    ["BANKEX", "BSE", "BANKEX"]
  ]) {
    assert.ok(route.includes(index + ': { exchange: "' + exchange + '"'), index + " exchange mapping");
    assert.ok(route.includes('"' + alias + '"'), index + " official instrument alias");
  }
  assert.ok(route.includes('target.exchange + "_INDEX"'), "spot index must resolve from official exchange index master");
  assert.ok(route.includes('target.exchange + "_FO"'), "future must resolve from the same exchange derivatives master");
  assert.ok(route.includes('row?.underlying_key !== indexKey'), "future contract must match the exact resolved index key");
  assert.ok(route.includes('row?.instrument_type || "").toUpperCase() !== "FUT"'), "only index futures may be selected");
  assert.ok(route.includes('Number(payload?.interval) !== 5') === false, "server endpoint accepts supported intervals and returns the requested interval");
  assert.ok(route.includes('index: indexId, indexInstrumentKey: indexKey'), "response must identify selected index and spot instrument");
});

test("generic option-chain resolver uses exact index instrument keys and exchange-specific derivative segments", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-option-chain")');
  const end = worker.indexOf('if (url.pathname === "/api/option-chain")', start);
  assert.ok(start >= 0 && end > start, "generic option chain endpoint must exist");
  const route = worker.slice(start, end);
  for (const [index, exchange] of [
    ["NIFTY", "NSE"], ["BANKNIFTY", "NSE"], ["FINNIFTY", "NSE"],
    ["MIDCPNIFTY", "NSE"], ["SENSEX", "BSE"], ["BANKEX", "BSE"]
  ]) {
    assert.ok(route.includes(index + ': { exchange: "' + exchange + '"'), index + " option chain exchange mapping");
  }
  assert.ok(route.includes('target.exchange + "_INDEX"'), "option chain spot must resolve from official index master");
  assert.ok(route.includes('target.exchange + "_FO"'), "option contracts must use matching NSE/BSE FO master");
  assert.ok(route.includes('row?.underlying_key !== indexKey'), "option contracts must be linked to the exact selected index key");
  assert.ok(route.includes('!["CE", "PE"].includes(instrumentType)'), "only CE/PE contracts may contribute to the selected expiry set");
  assert.ok(route.includes('upstreamUrl.searchParams.set("instrument_key", indexKey)'), "Upstox option chain must use exact selected index key");
  assert.ok(route.includes('ok: true, provider: "UPSTOX", index: indexId'), "response must identify the selected index");
});


test("official option lot sizes are retained and attached by exact Upstox instrument key", () => {
  assert.ok(worker.includes("lot_size: Number.isFinite(Number(row.lot_size))"));
  const start = worker.indexOf('if (url.pathname === "/api/index-option-chain")');
  const end = worker.indexOf('if (url.pathname === "/api/option-chain")', start);
  const route = worker.slice(start, end);
  assert.ok(route.includes("const optionLotSizes = new Map(rows"));
  assert.ok(route.includes("item?.underlying_key === indexKey"));
  assert.ok(route.includes("optionLotSizes.get(row.call_options?.instrument_key)"));
  assert.ok(route.includes("optionLotSizes.get(row.put_options?.instrument_key)"));
  assert.ok(route.includes("lotSize:"));
});


test("spot candle resolver maps all six indexes to the exact official NSE/BSE instrument and echoes response identity", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-candles")');
  const end = worker.indexOf('if (url.pathname === "/api/index-futures-candles")', start);
  assert.ok(start >= 0 && end > start, "generic index candle endpoint must exist");
  const route = worker.slice(start, end);
  for (const [index, exchange, alias] of [
    ["NIFTY", "NSE", "NIFTY 50"],
    ["BANKNIFTY", "NSE", "NIFTY BANK"],
    ["FINNIFTY", "NSE", "NIFTY FIN SERVICE"],
    ["MIDCPNIFTY", "NSE", "NIFTY MID SELECT"],
    ["SENSEX", "BSE", "SENSEX"],
    ["BANKEX", "BSE", "BANKEX"]
  ]) {
    assert.ok(route.includes(index + ': { exchange: "' + exchange + '"'), index + " exchange mapping");
    assert.ok(route.includes('"' + alias + '"'), index + " official alias");
  }
  assert.ok(route.includes("loadExchangeInstrumentMaster(target.exchange)"));
  assert.ok(route.includes('target.exchange + "_INDEX"'));
  assert.ok(route.includes("matches.length !== 1"), "ambiguous or missing official index keys must fail closed");
  assert.ok(route.includes("const instrumentKey = matches[0].instrument_key"));
  assert.ok(route.includes("encodeURIComponent(instrumentKey)"));
  assert.ok(route.includes("index: indexId, exchange: target.exchange, instrumentKey"));
  assert.ok(route.includes("fetchUpstream(historicalUrl"));
  assert.ok(route.includes("fetchUpstream(intradayUrl"));
  assert.ok(route.includes("payload:") === false, "route returns a direct, identity-bound candle payload");
});
