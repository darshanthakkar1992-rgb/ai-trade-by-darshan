"use strict";

// Remote contract smoke test for the public, read-only Cloudflare Worker.
// This validates endpoint availability and data identity/quality; it does not
// place orders and it does not require or expose the Upstox access token.
const BASE = "https://ai-trade-by-darshan-server.darshanthakkar1992.workers.dev";
const INDEXES = [
  ["NIFTY", "NSE"],
  ["BANKNIFTY", "NSE"],
  ["FINNIFTY", "NSE"],
  ["MIDCPNIFTY", "NSE"],
  ["SENSEX", "BSE"],
  ["BANKEX", "BSE"]
];
const CANDLE_SMOKE_INDEXES = [
  ["NIFTY", "NSE"],
  ["SENSEX", "BSE"]
];

async function getJson(path) {
  let lastError = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const response = await fetch(BASE + path, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(45000),
        cache: "no-store"
      });
      const raw = await response.text();
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch {}
      if (response.ok) {
        if (!body || typeof body !== "object") {
          throw new Error(path + " returned invalid JSON: " + raw.slice(0, 220));
        }
        return body;
      }
      const detail = body?.details == null ? "" :
        " details=" + JSON.stringify(body.details).slice(0, 220);
      const diagnostics = [
        "HTTP " + response.status,
        body?.error ? String(body.error) : "",
        detail,
        "cf-ray=" + (response.headers.get("cf-ray") || "--"),
        "retry-after=" + (response.headers.get("retry-after") || "--"),
        "body=" + raw.slice(0, 260).replace(/\\s+/g, " ")
      ].filter(Boolean).join(" • ");
      lastError = new Error(path + " returned " + diagnostics);
      if (![429, 500, 502, 503, 504].includes(response.status) || attempt === 5) {
        throw lastError;
      }
    } catch (error) {
      lastError = error;
      if (attempt === 5 || !/fetch failed|timed out|HTTP (429|500|502|503|504)/i.test(String(error?.message || error))) {
        throw error;
      }
    }
    await new Promise(resolve => setTimeout(resolve, attempt * 5000));
  }
  throw lastError || new Error(path + " request failed");
}

function validCandle(row, previousTime) {
  if (!Array.isArray(row) || row.length < 5) return false;
  const time = Date.parse(row[0]);
  const [open, high, low, close] = row.slice(1, 5).map(Number);
  return Number.isFinite(time) && time > previousTime &&
    [open, high, low, close].every(value => Number.isFinite(value) && value > 0) &&
    high >= Math.max(open, close) &&
    low <= Math.min(open, close) &&
    high >= low;
}

async function main() {
  // CI has no user's Cloudflare Access session. A 401/redirect proves the
  // private edge gate is enforced; do not try to bypass it with a service key.
  const accessProbe = await fetch(BASE + "/health", {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(30000),
    cache: "no-store",
    redirect: "manual"
  });
  const accessText = await accessProbe.text();
  let accessBody = null;
  try { accessBody = accessText ? JSON.parse(accessText) : null; } catch {}
  if (accessProbe.status === 401 && accessBody?.error === "ACCESS_REQUIRED") {
    const landing = await fetch(BASE + "/", {
      headers: { Accept: "text/html" },
      signal: AbortSignal.timeout(30000),
      cache: "no-store",
      redirect: "manual"
    });
    const landingHtml = await landing.text();
    if (landing.status !== 401 || !/Private access required/i.test(landingHtml)) {
      throw new Error("Worker private setup landing page was not served safely");
    }
    console.log("WORKER FAIL-CLOSED GUARD: ENFORCED • anonymous API denied • Cloudflare Zero Trust login is not yet confirmed");
    return;
  }
  if ([302, 303, 307, 308, 403].includes(accessProbe.status)) {
    console.log("EDGE AUTHENTICATION: ENFORCED • anonymous request stopped before Worker (HTTP " + accessProbe.status + ")");
    return;
  }
  if (accessProbe.status !== 200) {
    throw new Error("Unexpected unauthenticated Worker response: HTTP " + accessProbe.status +
      " • " + accessText.slice(0, 220));
  }
  const health = accessBody || await getJson("/health");
  console.log("WORKER HEALTH:", JSON.stringify({
    status: health.status, provider: health.provider,
    marketData: health.marketData, trading: health.trading,
    ordersEnabled: health.ordersEnabled
  }));
  if (health.status !== "SERVER RUNNING" ||
      health.provider !== "UPSTOX" ||
      health.marketData !== "TOKEN_CONFIGURED" ||
      health.trading !== "SIGNAL ONLY" ||
      health.ordersEnabled !== false) {
    throw new Error("Worker health/signal-only contract failed");
  }

  const universe = await getJson("/api/index-universe");
  console.log("OFFICIAL INSTRUMENT MASTER:", JSON.stringify({
    ok: universe.ok, source: universe.source,
    resolved: Array.isArray(universe.data)
      ? universe.data.map(row => ({ index: row.index, status: row.status, exchange: row.exchange }))
      : []
  }));
  if (universe.ok !== true || universe.provider !== "UPSTOX" ||
      universe.source !== "OFFICIAL_INSTRUMENT_MASTER" ||
      !Array.isArray(universe.data)) {
    throw new Error("Official index-universe endpoint contract failed");
  }

  const resolved = new Map(universe.data.map(row => [row.index, row]));
  for (const [index, exchange] of INDEXES) {
    const row = resolved.get(index);
    const prefix = exchange + "_INDEX|";
    if (!row || row.exchange !== exchange ||
        row.status !== "INSTRUMENT_RESOLVED" ||
        typeof row.instrumentKey !== "string" ||
        !row.instrumentKey.startsWith(prefix)) {
      throw new Error(index + " did not resolve uniquely in the official instrument master");
    }
  }

  const reports = [];
  for (const [index] of CANDLE_SMOKE_INDEXES) {
    const payload = await getJson("/api/index-candles?index=" +
      encodeURIComponent(index) + "&interval=5");
    if (payload.ok !== true || payload.provider !== "UPSTOX" ||
        payload.index !== index || Number(payload.interval) !== 5 ||
        typeof payload.instrumentKey !== "string" ||
        !Array.isArray(payload.data?.data?.candles)) {
      throw new Error(index + " live candle endpoint identity/shape failed");
    }

    const receivedAt = Date.parse(payload.receivedAt || "");
    const now = Date.now();
    if (!Number.isFinite(receivedAt) || now - receivedAt > 120000 ||
        receivedAt - now > 30000) {
      throw new Error(index + " candle response timestamp is stale or future-dated");
    }

    const candles = payload.data.data.candles;
    if (candles.length < 60) {
      throw new Error(index + " returned fewer than 60 historical 5-minute candles");
    }
    let previousTime = -Infinity;
    for (const candle of candles) {
      if (!validCandle(candle, previousTime)) {
        throw new Error(index + " returned malformed or non-chronological OHLC data");
      }
      previousTime = Date.parse(candle[0]);
    }
    const latestAgeDays = (now - previousTime) / 86400000;
    // Allow weekends and normal exchange holidays, but reject old snapshots.
    if (latestAgeDays > 14 || latestAgeDays < -1) {
      throw new Error(index + " latest candle is older than the 14-day smoke-test limit");
    }
    reports.push({
      index,
      candleCount: candles.length,
      latestCandle: new Date(previousTime).toISOString(),
      latestAgeDays: Number(latestAgeDays.toFixed(2))
    });
  }

  const bankexBreadth = await getJson("/api/index-breadth?index=BANKEX");
  if (bankexBreadth.ok !== true || bankexBreadth.provider !== "UPSTOX" ||
      bankexBreadth.index !== "BANKEX" || bankexBreadth.exchange !== "BSE" ||
      bankexBreadth.source !== "BSE_OFFICIAL_CONSTITUENT_API" ||
      !Array.isArray(bankexBreadth.constituents) || bankexBreadth.constituents.length !== 14 ||
      !Array.isArray(bankexBreadth.quotes) || bankexBreadth.quotes.length !== 14) {
    throw new Error("BANKEX official breadth roster/quote validation failed: " +
      JSON.stringify({
        ok: bankexBreadth?.ok, error: bankexBreadth?.error,
        details: bankexBreadth?.details,
        memberCount: bankexBreadth?.constituents?.length,
        quoteCount: bankexBreadth?.quotes?.length
      }));
  }

  console.log(JSON.stringify({
    worker: "HEALTHY",
    mode: "READ_ONLY_SIGNAL_ONLY",
    officialInstruments: INDEXES.length,
    validatedFiveMinuteFeeds: reports.length,
    candleSmokeTargets: CANDLE_SMOKE_INDEXES.map(([index]) => index),
    bankexOfficialMemberCount: bankexBreadth.constituents.length,
    bankexQuoteCount: bankexBreadth.quotes.length,
    bankexBreadthMode: bankexBreadth.mode,
    bankexConstituentAsOf: bankexBreadth.asOf,
    reports
  }, null, 2));
}

main().catch(error => {
  console.error("LIVE WORKER SMOKE TEST FAILED:", error.message);
  process.exitCode = 1;
});
