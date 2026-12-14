/**
 * AI TRADE BY DARSHAN — Cloudflare Worker
 * Read-only Upstox market-data proxy. Never places orders.
 *
 * Required Worker secret: UPSTOX_ACCESS_TOKEN
 * Optional vars: APP_ORIGIN (defaults to the published GitHub Pages origin)
 */
const DEFAULT_ORIGIN = "https://darshanthakkar1992-rgb.github.io";

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = new Set([
    env.APP_ORIGIN || DEFAULT_ORIGIN,
    "http://localhost:4173",
    "http://127.0.0.1:4173"
  ]);
  const headers = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store"
  };
  if (allowed.has(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers }
  });
}

export default {
  async fetch(request, env) {
    const headers = corsHeaders(request, env);
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== "GET") {
      return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405, headers);
    }

    if (url.pathname === "/" || url.pathname === "/health" || url.pathname === "/api/status") {
      const configured = Boolean(env.UPSTOX_ACCESS_TOKEN);
      return json({
        app: "AI TRADE BY DARSHAN",
        status: "SERVER RUNNING",
        server: "CLOUD",
        provider: "UPSTOX",
        marketData: configured ? "TOKEN_CONFIGURED" : "NOT_CONFIGURED",
        trading: "SIGNAL ONLY",
        ordersEnabled: false
      }, 200, headers);
    }

    if (url.pathname === "/api/candles") {
      if (!env.UPSTOX_ACCESS_TOKEN) {
        return json({ ok: false, provider: "UPSTOX", error: "TOKEN_NOT_CONFIGURED" }, 503, headers);
      }

      const instrumentKey = url.searchParams.get("instrument_key");
      const interval = url.searchParams.get("interval") || "5";
      if (!instrumentKey || instrumentKey.length > 400 ||
          !/^[A-Za-z0-9_|,: -]+$/.test(instrumentKey) ||
          !/^([1-9]|[1-9][0-9]|[12][0-9]{2}|300)$/.test(interval)) {
        return json({ ok: false, error: "INVALID_CANDLE_PARAMETERS" }, 400, headers);
      }

      const candleUrl = new URL(
        "https://api.upstox.com/v3/historical-candle/intraday/" +
        encodeURIComponent(instrumentKey) + "/minutes/" + interval
      );

      try {
        const upstream = await fetch(candleUrl.toString(), {
          method: "GET",
          headers: {
            "Accept": "application/json",
            "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN
          }
        });
        const body = await upstream.text();
        let data;
        try { data = JSON.parse(body); }
        catch { data = { message: "Unexpected response from Upstox." }; }

        if (!upstream.ok) {
          return json({
            ok: false,
            provider: "UPSTOX",
            upstreamStatus: upstream.status,
            error: "UPSTOX_CANDLE_REQUEST_FAILED",
            details: data
          }, upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502, headers);
        }

        return json({
          ok: true,
          provider: "UPSTOX",
          interval: Number(interval),
          instrumentKey,
          receivedAt: new Date().toISOString(),
          data
        }, 200, headers);
      } catch {
        return json({ ok: false, provider: "UPSTOX", error: "UPSTREAM_UNAVAILABLE" }, 502, headers);
      }
    }

    if (url.pathname !== "/api/ltp") {
      return json({ ok: false, error: "NOT_FOUND" }, 404, headers);
    }

    if (!env.UPSTOX_ACCESS_TOKEN) {
      return json({
        ok: false,
        provider: "UPSTOX",
        error: "TOKEN_NOT_CONFIGURED",
        message: "Set the UPSTOX_ACCESS_TOKEN Worker secret."
      }, 503, headers);
    }

    const instrumentKey = url.searchParams.get("instrument_key");
    if (!instrumentKey || instrumentKey.length > 4000 ||
        !/^[A-Za-z0-9_|,: -]+$/.test(instrumentKey)) {
      return json({ ok: false, error: "INVALID_INSTRUMENT_KEY" }, 400, headers);
    }

    const keys = instrumentKey.split(",");
    if (keys.length > 100) {
      return json({ ok: false, error: "TOO_MANY_INSTRUMENTS", max: 100 }, 400, headers);
    }

    const upstreamUrl = new URL("https://api.upstox.com/v3/market-quote/ltp");
    upstreamUrl.searchParams.set("instrument_key", instrumentKey);

    try {
      const upstream = await fetch(upstreamUrl.toString(), {
        method: "GET",
        headers: {
          "Accept": "application/json",
          "Authorization": `Bearer ${env.UPSTOX_ACCESS_TOKEN}`
        }
      });

      const body = await upstream.text();
      let data;
      try { data = JSON.parse(body); }
      catch { data = { message: "Unexpected response from Upstox." }; }

      if (!upstream.ok) {
        // Do not forward upstream headers or expose credentials.
        return json({
          ok: false,
          provider: "UPSTOX",
          upstreamStatus: upstream.status,
          error: "UPSTOX_REQUEST_FAILED",
          details: data
        }, upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502, headers);
      }

      return json({
        ok: true,
        provider: "UPSTOX",
        receivedAt: new Date().toISOString(),
        data
      }, 200, headers);
    } catch {
      return json({
        ok: false,
        provider: "UPSTOX",
        error: "UPSTREAM_UNAVAILABLE"
      }, 502, headers);
    }
  }
};
