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

test("index candle resolver prefers exact canonical Upstox keys for all six chart indices", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-candles")');
  const end = worker.indexOf('if (url.pathname === "/api/index-futures-candles")', start);
  assert.ok(start >= 0 && end > start, "generic index candle route must exist");
  const route = worker.slice(start, end);
  for (const key of [
    "NSE_INDEX|Nifty 50",
    "NSE_INDEX|Nifty Bank",
    "NSE_INDEX|Nifty Fin Service",
    "NSE_INDEX|NIFTY MID SELECT",
    "BSE_INDEX|SENSEX",
    "BSE_INDEX|BANKEX"
  ]) assert.ok(route.includes(key), "chart resolver must include canonical key " + key);
  assert.ok(route.includes("const exactMatch = masterPayload.find(row =>"));
  assert.ok(route.includes("const matches = exactMatch ? [exactMatch] : masterPayload.filter(row =>"));
  assert.ok(route.includes("AMBIGUOUS_INDEX_INSTRUMENT"));
});

test("multi-index option-chain accepts ISO expiry dates", () => {
  const allowedExpiryFixed = "nearest_expiry|next_expiry|third_expiry|current_week|next_week|far_week|current_month|next_month|far_month|\\d{4}-\\d{2}-\\d{2}";
  const dateCheckFixed = "!/^\\d{4}-\\d{2}-\\d{2}$/.test(expiry)";
  const allowedExpiryDoubleEscaped = "far_month|\\\\d{4}-\\\\d{2}-\\\\d{2}";
  const dateCheckDoubleEscaped = "!/^\\\\d{4}-\\\\d{2}-\\\\d{2}$/.test(expiry)";
  assert.ok(worker.includes(allowedExpiryFixed), "API allowlist must use digit tokens");
  assert.ok(worker.includes(dateCheckFixed), "date selector must recognize YYYY-MM-DD");
  assert.ok(!worker.includes(allowedExpiryDoubleEscaped), "API allowlist must not be double-escaped");
  assert.ok(!worker.includes(dateCheckDoubleEscaped), "date selector must not be double-escaped");

  const expiryPattern = new RegExp("^(nearest_expiry|next_expiry|third_expiry|current_week|next_week|far_week|current_month|next_month|far_month|\\d{4}-\\d{2}-\\d{2})$");
  assert.equal(expiryPattern.test("2026-12-31"), true);
  assert.equal(expiryPattern.test("current_week"), true);
  assert.equal(expiryPattern.test("nearest_expiry"), true);
  assert.equal(expiryPattern.test("next_expiry"), true);
});

test("generic option-chain resolver exposes the two nearest listed expiry selectors", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-option-chain")');
  const end = worker.indexOf('if (url.pathname === "/api/option-chain")', start);
  assert.ok(start >= 0 && end > start, "generic option chain endpoint must exist");
  const route = worker.slice(start, end);
  assert.ok(route.includes("resolveIndexOptionExpirySelectors(indexId, availableExpiries)"));
  assert.ok(route.includes("upstreamUrl.searchParams.set(\"expiry_date\", resolvedExpiry)"));
});

test("expiry selector resolves monthly-only indices and includes NIFTY month-end expiry", () => {
  const start = worker.indexOf("function resolveIndexOptionExpirySelectors(");
  const end = worker.indexOf("\n}\n", start);
  assert.ok(start >= 0 && end > start, "pure expiry resolver must exist");
  const resolverSource = worker.slice(start, end + 2);
  const resolve = new Function(resolverSource + "; return resolveIndexOptionExpirySelectors;")();

  for (const index of ["BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "BANKEX"]) {
    const selectors = resolve(index, ["2026-12-29", "2027-01-26", "2027-02-23"]);
    assert.equal(selectors.current_week, "2026-12-29", index + " current selector must fall back to nearest monthly expiry");
    assert.equal(selectors.next_week, "2027-01-26", index + " next selector must use next listed monthly expiry");
  }

  const nifty = resolve("NIFTY", ["2026-12-29", "2027-01-05", "2027-01-12", "2027-01-26"]);
  assert.equal(nifty.current_week, "2026-12-29", "NIFTY current selector must include the 29 December month-end expiry");
  assert.equal(nifty.next_week, "2027-01-05", "NIFTY next selector must move to the following listed expiry");
});



test("Upstox partial-success option chains are displayable only with at least five strikes", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-option-chain")');
  const end = worker.indexOf('if (url.pathname === "/api/option-chain")', start);
  const route = worker.slice(start, end);
  assert.ok(route.includes('["success", "partial_success"].includes(upstreamChainStatus)'));
  assert.ok(route.includes("body.data.length < 5"));
  assert.ok(route.includes("OPTION_CHAIN_PARTIAL_DATA_INSUFFICIENT"));
  assert.ok(route.includes("partial: partialChain"));
  assert.ok(route.includes("upstreamChainStatus"));
  assert.ok(route.includes("OPTION_CHAIN_UNDERLYING_MISMATCH"));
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


test("generic futures diagnostics expose current-session volume quality and mark prior-session BANKEX quotes stale", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-futures-candles")');
  const end = worker.indexOf('if (url.pathname === "/api/index-option-chain")', start);
  const route = worker.slice(start, end);
  assert.ok(route.includes("positiveVolumeTodayCount"));
  assert.ok(route.includes("zeroVolumeTodayCount"));
  assert.ok(route.includes("todayVolumeTotal"));
  assert.ok(route.includes('status: quoteIsCurrentSession ? "READY" : "STALE"'));
  assert.ok(route.includes("parsedLastTradeTime >= sessionStart"));
  assert.ok(route.includes("latestCompletedTodayAt"));
});

test("generic futures resolver is unique and permits optional underlying_type while preserving exact-key safety", () => {
  const matches = worker.match(/url\.pathname === "\/api\/index-futures-candles"/g) || [];
  assert.equal(matches.length, 1, "only one generic futures route may handle this path");
  const start = worker.indexOf('if (url.pathname === "/api/index-futures-candles")');
  const end = worker.indexOf('if (url.pathname === "/api/index-option-chain")', start);
  const route = worker.slice(start, end);
  assert.ok(route.includes('row?.underlying_key !== indexKey'), "contract must link to the exact resolved index key");
  assert.ok(route.includes('row?.underlying_type != null && String(row.underlying_type).toUpperCase() !== "INDEX"'),
    "a present conflicting underlying type is rejected");
  assert.ok(!route.includes('String(row?.underlying_type || "").toUpperCase() !== "INDEX"'),
    "missing optional underlying_type must not exclude a correctly keyed index future");
  assert.ok(route.includes("resolved-index-futures-v3-"), "future-resolution cache must be invalidated after resolver change");
});


test("generic futures response exposes source-level candle diagnostics", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-futures-candles")');
  const end = worker.indexOf('if (url.pathname === "/api/index-option-chain")', start);
  const route = worker.slice(start, end);
  for (const field of [
    "historicalCount: historicalCandles.length",
    "intradayCount: intradayCandles.length",
    "mergedCount: candles.length",
    "completedTodayCount",
    "latestHistoricalAt",
    "latestIntradayAt",
    "latestMergedAt",
    "candleDiagnostics"
  ]) assert.ok(route.includes(field), "missing futures candle diagnostic: " + field);
  assert.ok(route.includes('intervalMs = Number(interval) * 60000'));
  assert.ok(route.includes('sessionStart = Date.parse(today + "T09:15:00+05:30")'));
  assert.ok(route.includes('istDateString(new Date(Number(futureCandidate.expiry))) === today ? 930 : 945'),
    "each candidate must use the exchange cutoff associated with its own expiry");
  assert.ok(route.includes("time + intervalMs <= sessionEnd"),
    "completed-candle diagnostics must exclude bars ending after the exchange cutoff");
  assert.ok(route.includes("sessionEndMinute"), "response must expose the exchange-specific futures cutoff");
});


test("generic option-chain resolver uses exact index instrument keys and exchange-specific derivative segments", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-option-chain")');
  const end = worker.indexOf('if (url.pathname === "/api/option-chain")', start);
  assert.ok(start >= 0 && end > start, "generic option chain endpoint must exist");
  const route = worker.slice(start, end);
  const resolverStart = worker.indexOf("function resolveIndexOptionExpirySelectors(");
  const resolverEnd = worker.indexOf("\n}\n", resolverStart);
  const expiryResolver = worker.slice(resolverStart, resolverEnd + 2);
  assert.ok(expiryResolver.includes("const monthEndSet = new Set(monthExpiries)"));
  assert.ok(expiryResolver.includes("const weeklyExpiries = availableExpiries.filter(date => !monthEndSet.has(date))"),
    "monthly benchmark classification must remain explicit");
  assert.ok(expiryResolver.includes("weeklyBenchmarkIndexes"), "weekly selector must be restricted to exchange benchmark indices");
  assert.ok(expiryResolver.includes("weeklyExpiries.length ? weeklyExpiries : availableExpiries"),
    "monthly-only indices must fall back to listed monthly expiry dates");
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
  assert.ok(route.includes("fetchHistoricalCandleCached(historicalUrl"));
  assert.ok(route.includes("fetchIntradayCandleCached("));
});


test("Upstox V3 LTP quotes are matched by instrument_token, not the response object key", () => {
  const vm = require("node:vm");
  const helperStart = worker.indexOf("function normalizeInstrumentIdentity(value)");
  const helperEnd = worker.indexOf("// Upstox documents a 30-minute standard-API limit window.", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, "quote identity helpers must exist before upstream calls");
  const helpers = vm.runInNewContext(
    worker.slice(helperStart, helperEnd) +
    ";({ normalizeInstrumentIdentity, findQuoteForInstrumentKey })"
  );
  const v3Response = {
    "NSE_INDEX:NIFTY 50": {
      instrument_token: "NSE_INDEX|NIFTY 50", last_price: 25619.7
    },
    "NSE_INDEX:NIFTY BANK": {
      instrument_token: "NSE_INDEX|NIFTY BANK", last_price: 63491.7
    },
    "BSE_INDEX:SENSEX": {
      instrument_token: "BSE_INDEX|SENSEX", last_price: 83456.36
    }
  };
  assert.equal(helpers.findQuoteForInstrumentKey(v3Response, "NSE_INDEX|NIFTY 50").last_price, 25619.7);
  assert.equal(helpers.findQuoteForInstrumentKey(v3Response, "NSE_INDEX|NIFTY BANK").last_price, 63491.7);
  assert.equal(helpers.findQuoteForInstrumentKey(v3Response, "BSE_INDEX|SENSEX").last_price, 83456.36);
  assert.equal(helpers.findQuoteForInstrumentKey(v3Response, "BSE_INDEX|BANKEX"), null);
  assert.equal(helpers.normalizeInstrumentIdentity("NSE_INDEX:NIFTY 50"), "NSE_INDEX|NIFTY 50");

  const routeStart = worker.indexOf('if (url.pathname === "/api/index-overview")');
  const routeEnd = worker.indexOf('if (url.pathname !== "/api/ltp")', routeStart);
  const route = worker.slice(routeStart, routeEnd);
  assert.ok(route.includes("findQuoteForInstrumentKey(quoteData, instrumentKey)"));
  assert.ok(route.includes("matchedQuotes"));
  assert.ok(route.includes("quoteMatched: Boolean(quote && validPrice)"));
});


test("six-index paper option quote route validates official option keys and reads fresh executable depth through V3 full quotes", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-option-quotes")');
  const end = worker.indexOf('if (url.pathname === "/api/index-overview")', start);
  assert.ok(start >= 0 && end > start, "fresh multi-index option quote endpoint must exist");
  const route = worker.slice(start, end);
  assert.ok(route.includes('requestedKeys.length > 6'), "one batched request is bounded to six active positions");
  assert.ok(route.includes('loadExchangeInstrumentMaster("NSE")'));
  assert.ok(route.includes('loadExchangeInstrumentMaster("BSE")'));
  assert.ok(route.includes('instrument.underlying_key === indexKeys[name]'),
    "every option contract must resolve to an exact supported index underlying");
  assert.ok(route.includes('exchange + "_FO"'));
  assert.ok(route.includes('!["CE", "PE"].includes(optionType)'));
  assert.ok(route.includes('https://api.upstox.com/v3/market-quote/quotes'));
  assert.ok(route.includes("findQuoteForInstrumentKey(body.data, contract.instrumentKey)"));
  assert.ok(route.includes("quote.depth.buy[0]"));
  assert.ok(route.includes("quote.depth.sell[0]"));
  assert.ok(route.includes("timestamp: stamp"));
  assert.ok(route.includes("bidQty: Number(bid?.quantity)"));
  assert.ok(route.includes("askQty: Number(ask?.quantity)"));
  assert.ok(route.includes("UPSTOX_RATE_LIMITED"));
});


test("BANKEX raw futures diagnostics are opt-in and separate historical, intraday, merged and missing 5-minute bars", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-futures-candles")');
  const end = worker.indexOf('if (url.pathname === "/api/index-option-chain")', start);
  assert.ok(start >= 0 && end > start, "generic futures route must exist");
  const route = worker.slice(start, end);
  assert.ok(route.includes('indexId === "BANKEX" && Number(interval) === 5'));
  assert.ok(route.includes('url.searchParams.get("diagnostics") === "1"'),
    "raw session diagnostics must be opt-in");
  for (const field of [
    "historicalSession", "intradaySession", "mergedSession",
    "missingTimestamps", "zeroVolumeTimestamps", "expectedCount"
  ]) {
    assert.ok(route.includes(field), "diagnostic response must include " + field);
  }
  assert.ok(route.includes("sourceByTimestamp"),
    "merged candles must identify whether the intraday or historical response supplied each timestamp");
  assert.ok(route.includes("...(sessionDiagnostics ? { sessionDiagnostics } : {})"),
    "normal futures response must omit the optional diagnostic payload");
});


test("BANKEX diagnostics compare same-contract candle volume with the V3 full-quote daily volume and last trade time", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-futures-candles")');
  const end = worker.indexOf('if (url.pathname === "/api/index-option-chain")', start);
  assert.ok(start >= 0 && end > start, "generic futures endpoint must exist");
  const route = worker.slice(start, end);
  assert.ok(route.includes('https://api.upstox.com/v3/market-quote/quotes?instrument_key='));
  assert.ok(route.includes("findQuoteForInstrumentKey(quoteBody.data, future.instrument_key)"),
    "quote must match the same resolved futures instrument key");
  for (const field of [
    "dailyVolume", "candleVolumeTotal", "volumeDifference",
    "lastTradeAt", "openInterest", "totalBuyQuantity", "totalSellQuantity"
  ]) {
    assert.ok(route.includes(field), "market quote diagnostic must include " + field);
  }
  assert.ok(route.includes("QUOTE_RATE_LIMITED"),
    "quote diagnostic failure must be reported without failing candle data");
});


test("full expiry-specific option chain exposes actual expiry list, close prices and all displayed quote metrics", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-option-chain")');
  const end = worker.indexOf('if (url.pathname === "/api/option-chain")', start);
  const route = worker.slice(start, end);
  assert.ok(route.includes("availableExpiries: availableExpiries.slice(0, 24)"),
    "response must expose the actual instrument-master expiry dates for the selector");
  for (const field of ["closePrice:", "bidPrice:", "bidQty:", "askPrice:", "askQty:",
    "previousOi:", "volume:", "oi:", "delta:", "theta:", "gamma:", "vega:", "iv:"]) {
    assert.ok(route.includes(field), "option-chain response must include " + field);
  }
});


test("dashboard official closes use Upstox daily OHLC for all six exact index instruments", () => {
  const start = worker.indexOf('if (url.pathname === "/api/index-official-closes")');
  const end = worker.indexOf('if (url.pathname === "/api/index-overview")', start);
  assert.ok(start >= 0 && end > start, "official daily-close route must exist");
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
    assert.ok(route.includes('"' + alias + '"'), index + " official index alias");
  }
  assert.ok(route.includes("https://api.upstox.com/v3/market-quote/ohlc"));
  assert.ok(route.includes('searchParams.set("interval", "1d")'));
  assert.ok(route.includes("quote?.live_ohlc"));
  assert.ok(route.includes("quote?.prev_ohlc"));
  assert.ok(route.includes("marketStatuses"));
  assert.ok(route.includes('"NORMAL_CLOSE"'), "exchange close states must be recognized");
  assert.ok(route.includes("UPSTOX_OFFICIAL_DAILY_OHLC"));
});
