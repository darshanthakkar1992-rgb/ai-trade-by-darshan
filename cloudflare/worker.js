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

function istDateString(date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return values.year + "-" + values.month + "-" + values.day;
}

function subtractCalendarDays(dateString, days) {
  const date = new Date(dateString + "T00:00:00.000Z");
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}


function parseCsvRows(text) {
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
  if (lines.length < 6) return [];
  const parseLine = line => {
    const cells = []; let value = "", quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"' && line[i + 1] === '"' && quoted) { value += '"'; i++; }
      else if (ch === '"') quoted = !quoted;
      else if (ch === "," && !quoted) { cells.push(value.trim()); value = ""; }
      else value += ch;
    }
    cells.push(value.trim());
    return cells;
  };
  const headers = parseLine(lines[0]).map(v => v.toLowerCase().replace(/[^a-z]/g, ""));
  return lines.slice(1).map(line => {
    const cells = parseLine(line), row = {};
    headers.forEach((key, i) => { row[key] = cells[i] || ""; });
    return row;
  });
}
function parseBseConstituents(html) {
  const source = String(html || "");
  if (!/INDEX CONSTITUENTS/i.test(source)) return [];
  const rows = [];
  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let match;
  while ((match = rowRegex.exec(source))) {
    const cells = [...match[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)]
      .map(cell => cell[1].replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim());
    if (cells.length >= 2 && /^\d{5,6}$/.test(cells[1])) {
      rows.push({ company: cells[0], scripCode: cells[1] });
    }
  }
  return rows;
}

async function parseInstrumentMasterResponse(response) {
  const bytes = await response.arrayBuffer();
  const view = new Uint8Array(bytes);
  const isGzip = view.length >= 2 && view[0] === 0x1f && view[1] === 0x8b;
  let source;
  if (isGzip) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("GZIP_DECOMPRESSION_NOT_SUPPORTED");
    }
    const decompressed = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    source = await new Response(decompressed).text();
  } else {
    source = new TextDecoder("utf-8").decode(bytes);
  }
  return JSON.parse(source);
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

    // One-time Upstox V3 WebSocket authorization URL. The access token never reaches the browser.
    if (url.pathname === "/api/market-feed/authorize") {
      if (!env.UPSTOX_ACCESS_TOKEN) {
        return json({ ok: false, provider: "UPSTOX", error: "TOKEN_NOT_CONFIGURED" }, 503, headers);
      }
      try {
        const upstream = await fetch("https://api.upstox.com/v3/feed/market-data-feed/authorize", {
          method: "GET",
          headers: {
            "Accept": "application/json",
            "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN
          }
        });
        const body = await upstream.json().catch(() => ({}));
        const socketUrl = body?.data?.authorized_redirect_uri;
        if (!upstream.ok || typeof socketUrl !== "string" || !socketUrl.startsWith("wss://")) {
          return json({
            ok: false,
            provider: "UPSTOX",
            upstreamStatus: upstream.status,
            error: "UPSTOX_FEED_AUTHORIZATION_FAILED",
            details: body
          }, upstream.ok ? 502 : upstream.status, headers);
        }
        return json({
          ok: true,
          provider: "UPSTOX",
          feed: "V3",
          authorizedRedirectUri: socketUrl,
          oneTime: true,
          receivedAt: new Date().toISOString()
        }, 200, headers);
      } catch {
        return json({ ok: false, provider: "UPSTOX", error: "UPSTREAM_UNAVAILABLE" }, 502, headers);
      }
    }


    // Discover supported index instruments from the official Upstox instrument master.
    // Only unique exact alias matches are returned; no guessed instrument keys.
    if (url.pathname === "/api/index-universe") {
      if (!env.UPSTOX_ACCESS_TOKEN) {
        return json({ ok: false, provider: "UPSTOX", error: "TOKEN_NOT_CONFIGURED" }, 503, headers);
      }
      try {
        const masterHeaders = {
          "Accept": "application/json, text/plain, */*",
          "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
          "Referer": "https://upstox.com/developer/api-documentation/instruments/"
        };
        let rows = null;
        let masterStatus = 0;
        for (const masterUrl of [
          "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz"
        ]) {
          const response = await fetch(masterUrl, { headers: masterHeaders });
          masterStatus = response.status;
          if (!response.ok) continue;
          const parsed = await parseInstrumentMasterResponse(response);
          const parsedRows = Array.isArray(parsed) ? parsed : parsed?.data;
          if (Array.isArray(parsedRows)) rows = parsedRows;
        }
        if (!rows) {
          const exchangeRows = [];
          for (const exchange of ["NSE", "BSE"]) {
            const response = await fetch(
              "https://assets.upstox.com/market-quote/instruments/exchange/" + exchange + ".json.gz",
              { headers: masterHeaders }
            );
            masterStatus = response.status;
            if (!response.ok) continue;
            const parsed = await parseInstrumentMasterResponse(response);
            const parsedRows = Array.isArray(parsed) ? parsed : parsed?.data;
            if (Array.isArray(parsedRows)) exchangeRows.push(...parsedRows);
          }
          if (exchangeRows.length) rows = exchangeRows;
        }
        if (!rows) throw new Error("INSTRUMENT_MASTER_UNAVAILABLE_HTTP_" + masterStatus);
        const targets = [
          { id: "NIFTY", exchange: "NSE", aliases: ["Nifty 50", "NIFTY 50"] },
          { id: "BANKNIFTY", exchange: "NSE", aliases: ["Nifty Bank", "NIFTY BANK", "BANKNIFTY"] },
          { id: "FINNIFTY", exchange: "NSE", aliases: ["Nifty Financial Services", "NIFTY FIN SERVICE", "FINNIFTY"] },
          { id: "MIDCPNIFTY", exchange: "NSE", aliases: ["Nifty Midcap Select", "NIFTY MID SELECT", "MIDCPNIFTY"] },
          { id: "SENSEX", exchange: "BSE", aliases: ["SENSEX", "BSE SENSEX"] },
          { id: "BANKEX", exchange: "BSE", aliases: ["BANKEX", "BSE BANKEX"] }
        ];
        const normalize = value => String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        const data = targets.map(target => {
          const aliases = new Set(target.aliases.map(normalize));
          const matches = rows.filter(row => {
            const segment = String(row?.segment || "").toUpperCase();
            const expectedSegment = target.exchange + "_INDEX";
            if (segment !== expectedSegment || typeof row?.instrument_key !== "string") return false;
            return [row.trading_symbol, row.name, row.short_name, row.underlying_symbol]
              .some(value => aliases.has(normalize(value)));
          });
          if (matches.length !== 1) {
            return {
              index: target.id, exchange: target.exchange, instrumentKey: null,
              status: matches.length ? "AMBIGUOUS_INSTRUMENT" : "INSTRUMENT_NOT_FOUND",
              matchCount: matches.length
            };
          }
          const match = matches[0];
          return {
            index: target.id, exchange: target.exchange,
            instrumentKey: match.instrument_key,
            tradingSymbol: match.trading_symbol || match.name || target.id,
            status: "INSTRUMENT_RESOLVED"
          };
        });
        return json({
          ok: true, provider: "UPSTOX", source: "OFFICIAL_INSTRUMENT_MASTER",
          receivedAt: new Date().toISOString(), data
        }, 200, headers);
      } catch (error) {
        return json({
          ok: false, provider: "UPSTOX", error: "INDEX_UNIVERSE_UNAVAILABLE",
          details: String(error?.message || error).slice(0, 160)
        }, 502, headers);
      }
    }



    // Official exchange constituent membership + live Upstox quotes.
    // This endpoint intentionally produces unweighted advance/decline breadth only.
    if (url.pathname === "/api/index-breadth") {
      if (!env.UPSTOX_ACCESS_TOKEN) return json({ ok: false, error: "TOKEN_NOT_CONFIGURED" }, 503, headers);
      const indexId = String(url.searchParams.get("index") || "").toUpperCase();
      const sources = {
        NIFTY: { exchange: "NSE", url: "https://nsearchives.nseindia.com/content/indices/ind_nifty50list.csv", file: true },
        BANKNIFTY: { exchange: "NSE", url: "https://nsearchives.nseindia.com/content/indices/ind_niftybanklist.csv", file: true },
        FINNIFTY: { exchange: "NSE", url: "https://nsearchives.nseindia.com/content/indices/ind_niftyfinancelist.csv", file: true },
        MIDCPNIFTY: { exchange: "NSE", url: "https://nsearchives.nseindia.com/content/indices/ind_niftymidcapselectlist.csv", file: true },
        SENSEX: { exchange: "BSE", url: "https://www.bseindices.com/constituents/code/16", file: false },
        BANKEX: { exchange: "BSE", url: null, file: false, unverified: true }
      };
      const source = sources[indexId];
      if (!source) return json({ ok: false, error: "UNSUPPORTED_BREADTH_INDEX" }, 400, headers);
      // BANKEX membership is not yet mapped to a verified machine-readable official source.
      // Fail closed before any network request; never substitute a third-party or guessed list.
      if (source.unverified) {
        return json({
          ok: false, provider: "UPSTOX", index: indexId,
          error: "BREADTH_DATA_NOT_READY",
          details: "OFFICIAL_BANKEX_CONSTITUENT_SOURCE_NOT_VERIFIED"
        }, 503, headers);
      }
      try {
        const sourceResponse = await fetch(source.url, {
          headers: {
            "Accept": source.file ? "text/csv,text/plain,*/*" : "text/html,*/*",
            "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
            "Referer": source.exchange === "NSE" ? "https://www.niftyindices.com/" : "https://www.bseindices.com/"
          }
        });
        if (!sourceResponse.ok) throw new Error("OFFICIAL_CONSTITUENT_SOURCE_HTTP_" + sourceResponse.status);
        const lastModified = sourceResponse.headers.get("Last-Modified");
        if (!lastModified || !Number.isFinite(Date.parse(lastModified))) {
          throw new Error("OFFICIAL_CONSTITUENT_ASOF_NOT_PUBLISHED");
        }
        const asOf = new Date(lastModified).toISOString();
        if (Date.now() - Date.parse(asOf) > 45 * 86400000 || Date.parse(asOf) > Date.now() + 86400000) {
          throw new Error("OFFICIAL_CONSTITUENT_FILE_STALE");
        }
        const body = await sourceResponse.text();
        let members = [];
        if (source.file) {
          const rows = parseCsvRows(body);
          members = rows.map(row => ({
            symbol: String(row.symbol || row.tradingsymbol || "").trim().toUpperCase()
          })).filter(row => row.symbol);
        } else {
          if (!/BANKEX/i.test(body) && indexId === "BANKEX") throw new Error("BSE_BANKEX_INDEX_ID_NOT_VERIFIED");
          const rows = parseBseConstituents(body);
          members = rows.map(row => ({ symbol: row.scripCode, scripCode: row.scripCode }));
        }
        if (members.length < 5 || members.length > 100) throw new Error("OFFICIAL_CONSTITUENT_LIST_INVALID");
        const masterHeaders = {
          "Accept": "application/json, text/plain, */*",
          "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
          "Referer": "https://upstox.com/developer/api-documentation/instruments/"
        };
        let masterRows = null;
        const masterResponse = await fetch("https://assets.upstox.com/market-quote/instruments/exchange/" + source.exchange + ".json.gz", { headers: masterHeaders });
        if (!masterResponse.ok) throw new Error("INSTRUMENT_MASTER_UNAVAILABLE");
        const masterPayload = await parseInstrumentMasterResponse(masterResponse);
        masterRows = Array.isArray(masterPayload) ? masterPayload : masterPayload?.data;
        if (!Array.isArray(masterRows)) throw new Error("INVALID_INSTRUMENT_MASTER");
        let mapped = members.map(member => {
          const matches = masterRows.filter(row => {
            if (row.segment !== source.exchange + "_EQ" || typeof row.instrument_key !== "string") return false;
            if (source.exchange === "NSE") return String(row.trading_symbol || "").toUpperCase() === member.symbol;
            return String(row.exchange_token || "") === member.scripCode;
          });
          return matches.length === 1 ? {
            symbol: member.symbol, instrumentKey: matches[0].instrument_key
          } : null;
        });
        if (mapped.some(item => !item) || new Set(mapped.map(item => item.symbol)).size !== mapped.length) {
          throw new Error("CONSTITUENT_INSTRUMENT_MAPPING_INCOMPLETE_OR_AMBIGUOUS");
        }

        // Optional official component weights. Never estimate or hardcode weights.
        // The JSON is configured by the operator from an exchange-authorized export.
        let weightStatus = "WEIGHTS_NOT_CONFIGURED";
        if (env.OFFICIAL_INDEX_WEIGHTS_JSON) {
          let allWeights;
          try { allWeights = JSON.parse(env.OFFICIAL_INDEX_WEIGHTS_JSON); }
          catch { throw new Error("OFFICIAL_WEIGHT_CONFIGURATION_INVALID_JSON"); }
          const config = allWeights?.[indexId];
          const expectedWeightSource = source.exchange === "NSE"
            ? "NSE_DATA_INTELLIGENCE_COMPONENT_STOCKS"
            : "BSE_OFFICIAL_INDEX_COMPONENT_WEIGHTS";
          if (!config || config.source !== expectedWeightSource || !Array.isArray(config.constituents)) {
            throw new Error("OFFICIAL_INDEX_WEIGHT_SOURCE_NOT_CONFIGURED_OR_UNVERIFIED");
          }
          const weightAsOf = Date.parse(config.asOf || "");
          const maxWeightAgeDays = source.exchange === "NSE" ? 45 : 100;
          if (!Number.isFinite(weightAsOf) || weightAsOf > Date.now() + 86400000 ||
              Date.now() - weightAsOf > maxWeightAgeDays * 86400000) {
            throw new Error("OFFICIAL_INDEX_WEIGHTS_STALE_OR_INVALID");
          }
          const weightMap = new Map();
          for (const row of config.constituents) {
            const symbol = String(row?.symbol || "").trim().toUpperCase();
            const weight = Number(row?.weight);
            if (!symbol || !Number.isFinite(weight) || weight <= 0 || weightMap.has(symbol)) {
              throw new Error("OFFICIAL_INDEX_WEIGHTS_INVALID_OR_DUPLICATE");
            }
            weightMap.set(symbol, weight);
          }
          const totalWeight = [...weightMap.values()].reduce((sum, value) => sum + value, 0);
          if (Math.abs(totalWeight - 100) > 0.5 || weightMap.size !== mapped.length ||
              mapped.some(member => !weightMap.has(member.symbol)) ||
              [...weightMap.keys()].some(symbol => !mapped.some(member => member.symbol === symbol))) {
            throw new Error("OFFICIAL_INDEX_WEIGHTS_MEMBERSHIP_OR_TOTAL_MISMATCH");
          }
          mapped = mapped.map(member => ({ ...member, weight: weightMap.get(member.symbol) }));
          weightStatus = "OFFICIAL_WEIGHTED_COMPONENTS_READY";
        }
        const keys = mapped.map(item => item.instrumentKey);
        const quoteUrl = new URL("https://api.upstox.com/v3/market-quote/quotes");
        quoteUrl.searchParams.set("instrument_key", keys.join(","));
        const quoteResponse = await fetch(quoteUrl.toString(), {
          headers: { "Accept": "application/json", "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN }
        });
        const quotePayload = await quoteResponse.json().catch(() => ({}));
        if (!quoteResponse.ok || quotePayload?.status !== "success") throw new Error("LIVE_CONSTITUENT_QUOTES_UNAVAILABLE");
        const quoteRows = mapped.map(member => {
          const quoteKey = member.instrumentKey.replace("|", ":");
          const quote = quotePayload?.data?.[quoteKey];
          const quoteTime = Date.parse(quote?.timestamp || quote?.last_trade_time || "");
          const lastPrice = Number(quote?.last_price);
          const previousClose = Number(quote?.prev_close_price);
          if (!quote || !Number.isFinite(quoteTime) || Date.now() - quoteTime > 60000 ||
              quoteTime - Date.now() > 30000 || !Number.isFinite(lastPrice) || lastPrice <= 0 ||
              !Number.isFinite(previousClose) || previousClose <= 0) return null;
          return { ...member, lastPrice, previousClose, quoteTimestamp: new Date(quoteTime).toISOString() };
        });
        if (quoteRows.some(item => !item)) throw new Error("LIVE_CONSTITUENT_QUOTE_STALE_OR_INCOMPLETE");
        return json({
          ok: true, provider: "UPSTOX", index: indexId, exchange: source.exchange,
          source: source.exchange + "_OFFICIAL_CONSTITUENT_FILE",
          mode: weightStatus === "OFFICIAL_WEIGHTED_COMPONENTS_READY" ? "WEIGHTED_CONSTITUENT" : "UNWEIGHTED_ADVANCE_DECLINE",
          weightSource: weightStatus === "OFFICIAL_WEIGHTED_COMPONENTS_READY"
            ? (source.exchange === "NSE" ? "NSE_DATA_INTELLIGENCE_COMPONENT_STOCKS" : "BSE_OFFICIAL_INDEX_COMPONENT_WEIGHTS") : null,
          weightAsOf: weightStatus === "OFFICIAL_WEIGHTED_COMPONENTS_READY"
            ? new Date(Date.parse(JSON.parse(env.OFFICIAL_INDEX_WEIGHTS_JSON)[indexId].asOf)).toISOString() : null,
          asOf, receivedAt: new Date().toISOString(),
          constituents: mapped, quotes: quoteRows
        }, 200, headers);
      } catch (error) {
        return json({
          ok: false, provider: "UPSTOX", index: indexId,
          error: "BREADTH_DATA_NOT_READY",
          details: String(error?.message || error).slice(0, 180)
        }, 503, headers);
      }
    }

    // Generic live/history candle feed for any uniquely resolved supported index.
    // Index keys are resolved from the official master; callers cannot inject arbitrary keys.
    if (url.pathname === "/api/index-candles") {
      if (!env.UPSTOX_ACCESS_TOKEN) {
        return json({ ok: false, provider: "UPSTOX", error: "TOKEN_NOT_CONFIGURED" }, 503, headers);
      }
      const indexId = String(url.searchParams.get("index") || "").toUpperCase();
      const interval = String(url.searchParams.get("interval") || "5");
      const supportedIndexes = {
        NIFTY: { exchange: "NSE", aliases: ["NIFTY 50", "NIFTY50"] },
        BANKNIFTY: { exchange: "NSE", aliases: ["NIFTY BANK", "BANKNIFTY"] },
        FINNIFTY: { exchange: "NSE", aliases: ["NIFTY FIN SERVICE", "NIFTY FINANCIAL SERVICES", "FINNIFTY"] },
        MIDCPNIFTY: { exchange: "NSE", aliases: ["NIFTY MID SELECT", "NIFTY MIDCAP SELECT", "MIDCPNIFTY"] },
        SENSEX: { exchange: "BSE", aliases: ["SENSEX", "BSE SENSEX"] },
        BANKEX: { exchange: "BSE", aliases: ["BANKEX", "BSE BANKEX"] }
      };
      if (!supportedIndexes[indexId] || !/^(1|2|3|5|10|15|30|60|120|240)$/.test(interval)) {
        return json({
          ok: false, error: "INVALID_INDEX_CANDLE_PARAMETERS",
          supportedIndexes: Object.keys(supportedIndexes),
          supportedIntervals: [1, 2, 3, 5, 10, 15, 30, 60, 120, 240]
        }, 400, headers);
      }
      try {
        const target = supportedIndexes[indexId];
        const cache = typeof caches !== "undefined" ? caches.default : null;
        const cacheKey = new Request("https://ai-trade-by-darshan.internal/instrument-master-v2-" + target.exchange);
        let masterPayload = null;
        if (cache) {
          const cached = await cache.match(cacheKey);
          if (cached) masterPayload = await cached.json();
        }
        if (!masterPayload) {
          const masterHeaders = {
            "Accept": "application/json, text/plain, */*",
            "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
            "Referer": "https://upstox.com/developer/api-documentation/instruments/"
          };
          let rows = null;
          const complete = await fetch(
            "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz",
            { headers: masterHeaders }
          );
          if (complete.ok) {
            const parsed = await parseInstrumentMasterResponse(complete);
            const parsedRows = Array.isArray(parsed) ? parsed : parsed?.data;
            if (Array.isArray(parsedRows)) rows = parsedRows;
          }
          if (!rows) {
            const exchangeResponse = await fetch(
              "https://assets.upstox.com/market-quote/instruments/exchange/" + target.exchange + ".json.gz",
              { headers: masterHeaders }
            );
            if (!exchangeResponse.ok) throw new Error("INSTRUMENT_MASTER_UNAVAILABLE_HTTP_" + exchangeResponse.status);
            const parsed = await parseInstrumentMasterResponse(exchangeResponse);
            const parsedRows = Array.isArray(parsed) ? parsed : parsed?.data;
            if (!Array.isArray(parsedRows)) throw new Error("INVALID_INSTRUMENT_MASTER");
            rows = parsedRows;
          }
          masterPayload = rows;
          if (cache) {
            const cachedResponse = new Response(JSON.stringify(rows), {
              headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" }
            });
            await cache.put(cacheKey, cachedResponse);
          }
        }
        const aliases = new Set(target.aliases.map(value => value.toUpperCase().replace(/[^A-Z0-9]/g, "")));
        const matches = masterPayload.filter(row => {
          if (String(row?.segment || "").toUpperCase() !== target.exchange + "_INDEX" ||
              typeof row?.instrument_key !== "string") return false;
          return [row.trading_symbol, row.name, row.short_name, row.underlying_symbol]
            .some(value => aliases.has(String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "")));
        });
        if (matches.length !== 1) {
          return json({
            ok: false, provider: "UPSTOX",
            error: matches.length ? "AMBIGUOUS_INDEX_INSTRUMENT" : "INDEX_INSTRUMENT_NOT_FOUND",
            index: indexId, matchCount: matches.length
          }, 422, headers);
        }
        const instrumentKey = matches[0].instrument_key;
        const today = istDateString(new Date());
        const lookbackDays = Number(interval) <= 5 ? 7 : Number(interval) <= 15 ? 14 : 89;
        const fromDate = subtractCalendarDays(today, lookbackDays);
        const encodedKey = encodeURIComponent(instrumentKey);
        const historicalUrl = "https://api.upstox.com/v3/historical-candle/" +
          encodedKey + "/minutes/" + interval + "/" + today + "/" + fromDate;
        const intradayUrl = "https://api.upstox.com/v3/historical-candle/intraday/" +
          encodedKey + "/minutes/" + interval;
        const authHeaders = {
          "Accept": "application/json",
          "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN
        };
        const [historicalResponse, intradayResponse] = await Promise.all([
          fetch(historicalUrl, { headers: authHeaders }),
          fetch(intradayUrl, { headers: authHeaders })
        ]);
        const [historicalData, intradayData] = await Promise.all([
          historicalResponse.json().catch(() => ({})),
          intradayResponse.json().catch(() => ({}))
        ]);
        if (!historicalResponse.ok || !intradayResponse.ok ||
            historicalData?.status !== "success" || intradayData?.status !== "success") {
          return json({
            ok: false, provider: "UPSTOX", index: indexId, instrumentKey,
            error: "INDEX_CANDLE_UPSTREAM_FAILED",
            historicalStatus: historicalResponse.status,
            intradayStatus: intradayResponse.status,
            details: !historicalResponse.ok ? historicalData : intradayData
          }, 502, headers);
        }
        const historicalCandles = historicalData?.data?.candles || [];
        const intradayCandles = intradayData?.data?.candles || [];
        const candleMap = new Map();
        for (const candle of [...historicalCandles, ...intradayCandles]) {
          if (Array.isArray(candle) && candle.length >= 5 && candle[0]) {
            candleMap.set(String(candle[0]), candle);
          }
        }
        const candles = Array.from(candleMap.values()).sort(
          (a, b) => Date.parse(a[0]) - Date.parse(b[0])
        );
        let previousTime = -Infinity;
        for (const candle of candles) {
          const time = Date.parse(candle[0]);
          const values = candle.slice(1, 5).map(Number);
          if (!Number.isFinite(time) || time <= previousTime ||
              !values.every(value => Number.isFinite(value) && value > 0) ||
              values[1] < Math.max(values[0], values[3]) ||
              values[2] > Math.min(values[0], values[3]) ||
              values[1] < values[2]) {
            throw new Error("INVALID_INDEX_CANDLE_DATA");
          }
          previousTime = time;
        }
        return json({
          ok: true, provider: "UPSTOX", source: "OFFICIAL_INDEX_INSTRUMENT",
          index: indexId, exchange: target.exchange, instrumentKey,
          tradingSymbol: matches[0].trading_symbol || matches[0].name || indexId,
          interval: Number(interval), receivedAt: new Date().toISOString(),
          historyFrom: fromDate, historyTo: today,
          candleCount: candles.length,
          data: { status: "success", data: { candles } }
        }, 200, headers);
      } catch (error) {
        return json({
          ok: false, provider: "UPSTOX", index: indexId,
          error: "INDEX_CANDLE_DATA_UNAVAILABLE",
          details: String(error?.message || error).slice(0, 160)
        }, 502, headers);
      }
    }


    // Resolve the nearest unexpired index future dynamically for volume/VWAP confirmation.
    if (url.pathname === "/api/index-futures-candles") {
      if (!env.UPSTOX_ACCESS_TOKEN) return json({ ok: false, provider: "UPSTOX", error: "TOKEN_NOT_CONFIGURED" }, 503, headers);
      const indexId = String(url.searchParams.get("index") || "").toUpperCase();
      const interval = String(url.searchParams.get("interval") || "5");
      const supportedIndexes = {
        NIFTY: { exchange: "NSE", aliases: ["NIFTY 50", "NIFTY50"] },
        BANKNIFTY: { exchange: "NSE", aliases: ["NIFTY BANK", "BANKNIFTY"] },
        FINNIFTY: { exchange: "NSE", aliases: ["NIFTY FIN SERVICE", "NIFTY FINANCIAL SERVICES", "FINNIFTY"] },
        MIDCPNIFTY: { exchange: "NSE", aliases: ["NIFTY MID SELECT", "NIFTY MIDCAP SELECT", "MIDCPNIFTY"] },
        SENSEX: { exchange: "BSE", aliases: ["SENSEX", "BSE SENSEX"] },
        BANKEX: { exchange: "BSE", aliases: ["BANKEX", "BSE BANKEX"] }
      };
      if (!supportedIndexes[indexId] || !/^(1|2|3|5|10|15|30|60|120|240)$/.test(interval)) {
        return json({ ok: false, error: "INVALID_INDEX_FUTURES_PARAMETERS" }, 400, headers);
      }
      try {
        const target = supportedIndexes[indexId];
        const cache = typeof caches !== "undefined" ? caches.default : null;
        // Cache only the tiny resolved index/future pair, not the entire multi-megabyte
        // instrument master. Serializing and caching every instrument can itself exhaust
        // the Worker CPU/memory budget on a cold request.
        const cacheKey = new Request("https://ai-trade-by-darshan.internal/resolved-index-future-v1-" + indexId);
        let resolved = null;
        if (cache) {
          const cached = await cache.match(cacheKey);
          if (cached) resolved = await cached.json();
        }
        const now = Date.now();
        let indexKey = resolved?.indexKey || null;
        let future = resolved?.future || null;
        if (!indexKey || !future || !Number.isFinite(Number(future.expiry)) || Number(future.expiry) < now) {
          const masterHeaders = {
            "Accept": "application/json, text/plain, */*",
            "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
            "Referer": "https://upstox.com/developer/api-documentation/instruments/"
          };
          // Use the exchange-specific master only. Falling back to the much larger
          // complete master increases the chance of Cloudflare error 1102.
          const masterResponse = await fetch(
            "https://assets.upstox.com/market-quote/instruments/exchange/" + target.exchange + ".json.gz",
            { headers: masterHeaders }
          );
          if (!masterResponse.ok) throw new Error("EXCHANGE_INSTRUMENT_MASTER_UNAVAILABLE_HTTP_" + masterResponse.status);
          const parsed = await parseInstrumentMasterResponse(masterResponse);
          const rows = Array.isArray(parsed) ? parsed : parsed?.data;
          if (!Array.isArray(rows)) throw new Error("INVALID_INSTRUMENT_MASTER");
          const aliases = new Set(target.aliases.map(value => value.toUpperCase().replace(/[^A-Z0-9]/g, "")));
          let indexMatchCount = 0;
          for (const row of rows) {
            if (String(row?.segment || "").toUpperCase() !== target.exchange + "_INDEX" ||
                typeof row?.instrument_key !== "string") continue;
            const matched = [row.trading_symbol, row.name, row.short_name, row.underlying_symbol]
              .some(value => aliases.has(String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "")));
            if (matched) { indexKey = row.instrument_key; indexMatchCount++; }
          }
          if (indexMatchCount !== 1) throw new Error(indexMatchCount ? "AMBIGUOUS_INDEX_INSTRUMENT" : "INDEX_INSTRUMENT_NOT_FOUND");
          let futureMatchCount = 0;
          future = null;
          for (const row of rows) {
            if (String(row?.segment || "").toUpperCase() !== target.exchange + "_FO" ||
                String(row?.instrument_type || "").toUpperCase() !== "FUT" ||
                String(row?.underlying_type || "").toUpperCase() !== "INDEX" ||
                row?.underlying_key !== indexKey || typeof row?.instrument_key !== "string") continue;
            const expiry = Number(row?.expiry);
            if (!Number.isFinite(expiry) || expiry < now) continue;
            futureMatchCount++;
            if (!future || expiry < Number(future.expiry)) {
              future = {
                instrument_key: row.instrument_key,
                trading_symbol: row.trading_symbol || null,
                expiry
              };
            }
          }
          if (!future) return json({
            ok: false, provider: "UPSTOX", index: indexId,
            error: "INDEX_FUTURE_NOT_AVAILABLE", eligibleFutureCount: futureMatchCount
          }, 422, headers);
          if (cache) {
            await cache.put(cacheKey, new Response(JSON.stringify({ indexKey, future }), {
              headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=1800" }
            }));
          }
        }
        const today = istDateString(new Date());
        const lookbackDays = Number(interval) <= 5 ? 7 : Number(interval) <= 15 ? 14 : 89;
        const fromDate = subtractCalendarDays(today, lookbackDays);
        const encodedKey = encodeURIComponent(future.instrument_key);
        const authHeaders = { "Accept": "application/json", "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN };
        const historicalUrl = "https://api.upstox.com/v3/historical-candle/" + encodedKey + "/minutes/" + interval + "/" + today + "/" + fromDate;
        const intradayUrl = "https://api.upstox.com/v3/historical-candle/intraday/" + encodedKey + "/minutes/" + interval;
        const [historicalResponse, intradayResponse] = await Promise.all([fetch(historicalUrl, { headers: authHeaders }), fetch(intradayUrl, { headers: authHeaders })]);
        const [historicalData, intradayData] = await Promise.all([historicalResponse.json().catch(() => ({})), intradayResponse.json().catch(() => ({}))]);
        if (!historicalResponse.ok || !intradayResponse.ok || historicalData?.status !== "success" || intradayData?.status !== "success") {
          return json({ ok: false, provider: "UPSTOX", index: indexId, error: "INDEX_FUTURES_UPSTREAM_FAILED", historicalStatus: historicalResponse.status, intradayStatus: intradayResponse.status }, 502, headers);
        }
        const candleMap = new Map();
        for (const candle of [...(historicalData?.data?.candles || []), ...(intradayData?.data?.candles || [])]) {
          if (Array.isArray(candle) && candle.length >= 6 && candle[0]) candleMap.set(String(candle[0]), candle);
        }
        const candles = Array.from(candleMap.values()).sort((a, b) => Date.parse(a[0]) - Date.parse(b[0]));
        let previousTime = -Infinity;
        for (const candle of candles) {
          const time = Date.parse(candle[0]);
          const values = candle.slice(1, 5).map(Number);
          const volume = Number(candle[5]);
          if (!Number.isFinite(time) || time <= previousTime || !values.every(value => Number.isFinite(value) && value > 0) ||
              !Number.isFinite(volume) || volume < 0 || values[1] < Math.max(values[0], values[3]) ||
              values[2] > Math.min(values[0], values[3]) || values[1] < values[2]) throw new Error("INVALID_INDEX_FUTURES_CANDLES");
          previousTime = time;
        }
        return json({ ok: true, provider: "UPSTOX", index: indexId, indexInstrumentKey: indexKey,
          instrumentKey: future.instrument_key, tradingSymbol: future.trading_symbol, expiry: future.expiry,
          interval: Number(interval), receivedAt: new Date().toISOString(),
          data: { status: "success", data: { candles } } }, 200, headers);
      } catch (error) {
        return json({ ok: false, provider: "UPSTOX", index: indexId, error: "INDEX_FUTURES_DATA_UNAVAILABLE", details: String(error?.message || error).slice(0, 160) }, 502, headers);
      }
    }

    // Generic index option-chain endpoint. Availability is verified by Upstox per underlying;
    // unsupported or unlisted contracts return DATA NOT READY rather than a guessed chain.
    if (url.pathname === "/api/index-option-chain") {
      if (!env.UPSTOX_ACCESS_TOKEN) {
        return json({ ok: false, provider: "UPSTOX", error: "TOKEN_NOT_CONFIGURED" }, 503, headers);
      }
      const indexId = String(url.searchParams.get("index") || "").toUpperCase();
      const expiry = url.searchParams.get("expiry") || "current_week";
      const definitions = {
        NIFTY: { exchange: "NSE", aliases: ["NIFTY 50", "NIFTY50"] },
        BANKNIFTY: { exchange: "NSE", aliases: ["NIFTY BANK", "BANKNIFTY"] },
        FINNIFTY: { exchange: "NSE", aliases: ["NIFTY FIN SERVICE", "NIFTY FINANCIAL SERVICES", "FINNIFTY"] },
        MIDCPNIFTY: { exchange: "NSE", aliases: ["NIFTY MID SELECT", "NIFTY MIDCAP SELECT", "MIDCPNIFTY"] },
        SENSEX: { exchange: "BSE", aliases: ["SENSEX", "BSE SENSEX"] },
        BANKEX: { exchange: "BSE", aliases: ["BANKEX", "BSE BANKEX"] }
      };
      if (!definitions[indexId] ||
          !/^(current_week|next_week|far_week|current_month|next_month|far_month|\d{4}-\d{2}-\d{2})$/.test(expiry)) {
        return json({ ok: false, error: "INVALID_INDEX_OPTION_CHAIN_PARAMETERS" }, 400, headers);
      }
      try {
        const target = definitions[indexId];
        const cache = typeof caches !== "undefined" ? caches.default : null;
        const cacheKey = new Request("https://ai-trade-by-darshan.internal/instrument-master-v2-" + target.exchange);
        let rows = null;
        if (cache) {
          const cached = await cache.match(cacheKey);
          if (cached) rows = await cached.json();
        }
        if (!rows) {
          const masterHeaders = {
            "Accept": "application/json, text/plain, */*",
            "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
            "Referer": "https://upstox.com/developer/api-documentation/instruments/"
          };
          // Load the exchange-specific instrument master first to keep cold-start
          // parsing within Cloudflare Worker CPU and memory limits.
          let masterResponse = await fetch(
            "https://assets.upstox.com/market-quote/instruments/exchange/" + target.exchange + ".json.gz",
            { headers: masterHeaders }
          );
          if (!masterResponse.ok) {
            masterResponse = await fetch(
              "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz",
              { headers: masterHeaders }
            );
          }
          if (!masterResponse.ok) throw new Error("INSTRUMENT_MASTER_UNAVAILABLE_HTTP_" + masterResponse.status);
          const parsed = await parseInstrumentMasterResponse(masterResponse);
          rows = Array.isArray(parsed) ? parsed : parsed?.data;
          if (!Array.isArray(rows)) throw new Error("INVALID_INSTRUMENT_MASTER");
          if (cache) await cache.put(cacheKey, new Response(JSON.stringify(rows), {
            headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" }
          }));
        }
        const aliases = new Set(target.aliases.map(value => value.toUpperCase().replace(/[^A-Z0-9]/g, "")));
        let indexKey = null;
        let indexMatchCount = 0;
        for (const row of rows) {
          if (String(row?.segment || "").toUpperCase() !== target.exchange + "_INDEX" ||
              typeof row?.instrument_key !== "string") continue;
          if ([row.trading_symbol, row.name, row.short_name, row.underlying_symbol]
            .some(value => aliases.has(String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "")))) {
            indexKey = row.instrument_key;
            indexMatchCount++;
          }
        }
        if (indexMatchCount !== 1) {
          return json({
            ok: false, provider: "UPSTOX", index: indexId,
            error: indexMatchCount ? "AMBIGUOUS_INDEX_INSTRUMENT" : "INDEX_INSTRUMENT_NOT_FOUND",
            matchCount: indexMatchCount
          }, 422, headers);
        }

        const toIstDate = value => {
          const parts = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
          }).formatToParts(new Date(Number(value)));
          const part = type => parts.find(item => item.type === type)?.value || "";
          return part("year") + "-" + part("month") + "-" + part("day");
        };
        const todayIst = istDateString(new Date());
        const expirySet = new Set();
        for (const row of rows) {
          const segment = String(row?.segment || "").toUpperCase();
          const instrumentType = String(row?.instrument_type || row?.option_type || "").toUpperCase();
          const expiryMs = Number(row?.expiry);
          if (segment !== target.exchange + "_FO" ||
              row?.underlying_key !== indexKey ||
              !["CE", "PE"].includes(instrumentType) ||
              !Number.isFinite(expiryMs)) continue;
          const expiryDate = toIstDate(expiryMs);
          if (expiryDate >= todayIst) expirySet.add(expiryDate);
        }
        const availableExpiries = [...expirySet].sort();
        let resolvedExpiry = expiry;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry)) {
          const byMonth = new Map();
          for (const date of availableExpiries) {
            const month = date.slice(0, 7);
            if (!byMonth.has(month)) byMonth.set(month, []);
            byMonth.get(month).push(date);
          }
          const monthExpiries = [...byMonth.values()].map(dates => dates[dates.length - 1]);
          const selectors = {
            current_week: availableExpiries[0],
            next_week: availableExpiries[1],
            far_week: availableExpiries[2],
            current_month: monthExpiries[0],
            next_month: monthExpiries[1],
            far_month: monthExpiries[2]
          };
          resolvedExpiry = selectors[expiry];
        }
        if (!resolvedExpiry || !availableExpiries.includes(resolvedExpiry)) {
          return json({
            ok: false, provider: "UPSTOX", index: indexId,
            error: "OPTION_EXPIRY_NOT_AVAILABLE",
            requestedExpiry: expiry, availableExpiries: availableExpiries.slice(0, 8)
          }, 422, headers);
        }
        const upstreamUrl = new URL("https://api.upstox.com/v2/option/chain");
        upstreamUrl.searchParams.set("instrument_key", indexKey);
        upstreamUrl.searchParams.set("expiry_date", resolvedExpiry);
        const upstream = await fetch(upstreamUrl.toString(), {
          headers: { "Accept": "application/json", "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN }
        });
        const body = await upstream.json().catch(() => ({}));
        if (!upstream.ok || body?.status !== "success" || !Array.isArray(body?.data) || !body.data.length) {
          return json({
            ok: false, provider: "UPSTOX", index: indexId,
            error: "OPTION_CHAIN_NOT_AVAILABLE_FOR_INDEX",
            upstreamStatus: upstream.status,
            details: body
          }, upstream.ok ? 422 : upstream.status, headers);
        }
        const data = body.data.map(row => ({
          expiry: row.expiry,
          strikePrice: Number(row.strike_price),
          underlyingSpotPrice: Number(row.underlying_spot_price),
          pcr: Number(row.pcr),
          call: {
            instrumentKey: row.call_options?.instrument_key || null,
            ltp: Number(row.call_options?.market_data?.ltp) || 0,
            volume: Number(row.call_options?.market_data?.volume) || 0,
            oi: Number(row.call_options?.market_data?.oi) || 0,
            previousOi: Number(row.call_options?.market_data?.prev_oi) || 0,
            delta: Number(row.call_options?.option_greeks?.delta),
            theta: Number(row.call_options?.option_greeks?.theta),
            gamma: Number(row.call_options?.option_greeks?.gamma),
            vega: Number(row.call_options?.option_greeks?.vega),
            iv: Number(row.call_options?.option_greeks?.iv),
            bidPrice: Number(row.call_options?.market_data?.bid_price) || 0,
            bidQty: Number(row.call_options?.market_data?.bid_qty) || 0,
            askPrice: Number(row.call_options?.market_data?.ask_price) || 0,
            askQty: Number(row.call_options?.market_data?.ask_qty) || 0
          },
          put: {
            instrumentKey: row.put_options?.instrument_key || null,
            ltp: Number(row.put_options?.market_data?.ltp) || 0,
            volume: Number(row.put_options?.market_data?.volume) || 0,
            oi: Number(row.put_options?.market_data?.oi) || 0,
            previousOi: Number(row.put_options?.market_data?.prev_oi) || 0,
            delta: Number(row.put_options?.option_greeks?.delta),
            theta: Number(row.put_options?.option_greeks?.theta),
            gamma: Number(row.put_options?.option_greeks?.gamma),
            vega: Number(row.put_options?.option_greeks?.vega),
            iv: Number(row.put_options?.option_greeks?.iv),
            bidPrice: Number(row.put_options?.market_data?.bid_price) || 0,
            bidQty: Number(row.put_options?.market_data?.bid_qty) || 0,
            askPrice: Number(row.put_options?.market_data?.ask_price) || 0,
            askQty: Number(row.put_options?.market_data?.ask_qty) || 0
          }
        })).filter(row => Number.isFinite(row.strikePrice) && row.strikePrice > 0);
        const spots = data.map(row => row.underlyingSpotPrice).filter(value => Number.isFinite(value) && value > 0);
        const referenceSpot = spots[0];
        const consistentSpot = spots.length === data.length && spots.every(value =>
          Math.abs(value - referenceSpot) / Math.max(value, referenceSpot) <= 0.002
        );
        const nearestStrikeDistance = referenceSpot
          ? Math.min(...data.map(row => Math.abs(row.strikePrice - referenceSpot) / referenceSpot))
          : Infinity;
        if (!consistentSpot || nearestStrikeDistance > 0.03) {
          return json({
            ok: false, provider: "UPSTOX", index: indexId,
            error: "OPTION_CHAIN_SPOT_STRIKE_MISMATCH",
            nearestStrikeDistancePct: Number.isFinite(nearestStrikeDistance)
              ? Number((nearestStrikeDistance * 100).toFixed(2)) : null
          }, 502, headers);
        }
        const callOi = data.reduce((sum, row) => sum + row.call.oi, 0);
        const putOi = data.reduce((sum, row) => sum + row.put.oi, 0);
        return json({
          ok: true, provider: "UPSTOX", index: indexId,
          instrumentKey: indexKey,
          expiry: data[0]?.expiry || resolvedExpiry,
          underlyingSpotPrice: referenceSpot,
          receivedAt: new Date().toISOString(),
          totals: { callOi, putOi, pcr: callOi > 0 ? putOi / callOi : null },
          data
        }, 200, headers);
      } catch (error) {
        return json({
          ok: false, provider: "UPSTOX", index: indexId,
          error: "INDEX_OPTION_CHAIN_UNAVAILABLE",
          details: String(error?.message || error).slice(0, 160)
        }, 502, headers);
      }
    }

    // NIFTY option-chain snapshot. Relative expiry keywords roll forward automatically.
    if (url.pathname === "/api/option-chain") {
      if (!env.UPSTOX_ACCESS_TOKEN) {
        return json({ ok: false, provider: "UPSTOX", error: "TOKEN_NOT_CONFIGURED" }, 503, headers);
      }
      const underlying = url.searchParams.get("underlying") || "NIFTY";
      const instrumentKey = underlying === "NIFTY" ? "NSE_INDEX|Nifty 50" : null;
      const expiry = url.searchParams.get("expiry") || "current_week";
      const validExpiry = /^(current_week|next_week|far_week|current_month|next_month|far_month|\d{4}-\d{2}-\d{2})$/.test(expiry);
      if (!instrumentKey || !validExpiry) {
        return json({ ok: false, error: "INVALID_OPTION_CHAIN_PARAMETERS", supportedUnderlying: ["NIFTY"] }, 400, headers);
      }
      try {
        const upstreamUrl = new URL("https://api.upstox.com/v2/option/chain");
        upstreamUrl.searchParams.set("instrument_key", instrumentKey);
        upstreamUrl.searchParams.set("expiry_date", expiry);
        const upstream = await fetch(upstreamUrl.toString(), {
          method: "GET",
          headers: {
            "Accept": "application/json",
            "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN
          }
        });
        const body = await upstream.json().catch(() => ({}));
        if (!upstream.ok || body?.status !== "success" || !Array.isArray(body?.data)) {
          return json({
            ok: false,
            provider: "UPSTOX",
            upstreamStatus: upstream.status,
            error: "UPSTOX_OPTION_CHAIN_REQUEST_FAILED",
            details: body
          }, upstream.ok ? 502 : upstream.status, headers);
        }
        const rows = body.data.map(row => ({
          expiry: row.expiry,
          strikePrice: Number(row.strike_price),
          underlyingSpotPrice: Number(row.underlying_spot_price),
          pcr: Number(row.pcr),
          call: {
            instrumentKey: row.call_options?.instrument_key || null,
            ltp: Number(row.call_options?.market_data?.ltp) || 0,
            volume: Number(row.call_options?.market_data?.volume) || 0,
            oi: Number(row.call_options?.market_data?.oi) || 0,
            previousOi: Number(row.call_options?.market_data?.prev_oi) || 0,
            delta: Number(row.call_options?.option_greeks?.delta),
            theta: Number(row.call_options?.option_greeks?.theta),
            gamma: Number(row.call_options?.option_greeks?.gamma),
            vega: Number(row.call_options?.option_greeks?.vega),
            iv: Number(row.call_options?.option_greeks?.iv),
            bidPrice: Number(row.call_options?.market_data?.bid_price) || 0,
            bidQty: Number(row.call_options?.market_data?.bid_qty) || 0,
            askPrice: Number(row.call_options?.market_data?.ask_price) || 0,
            askQty: Number(row.call_options?.market_data?.ask_qty) || 0
          },
          put: {
            instrumentKey: row.put_options?.instrument_key || null,
            ltp: Number(row.put_options?.market_data?.ltp) || 0,
            volume: Number(row.put_options?.market_data?.volume) || 0,
            oi: Number(row.put_options?.market_data?.oi) || 0,
            previousOi: Number(row.put_options?.market_data?.prev_oi) || 0,
            delta: Number(row.put_options?.option_greeks?.delta),
            theta: Number(row.put_options?.option_greeks?.theta),
            gamma: Number(row.put_options?.option_greeks?.gamma),
            vega: Number(row.put_options?.option_greeks?.vega),
            iv: Number(row.put_options?.option_greeks?.iv),
            bidPrice: Number(row.put_options?.market_data?.bid_price) || 0,
            bidQty: Number(row.put_options?.market_data?.bid_qty) || 0,
            askPrice: Number(row.put_options?.market_data?.ask_price) || 0,
            askQty: Number(row.put_options?.market_data?.ask_qty) || 0
          }
        })).filter(row => Number.isFinite(row.strikePrice));
        const spotValues = rows.map(row => row.underlyingSpotPrice).filter(value => Number.isFinite(value) && value > 0);
        const uniqueSpots = spotValues.filter(value =>
          spotValues.every(other => Math.abs(value - other) / Math.max(value, other) <= 0.002)
        );
        const referenceSpot = uniqueSpots.length ? uniqueSpots[0] : null;
        const nearestStrikeDistance = referenceSpot
          ? Math.min(...rows.map(row => Math.abs(row.strikePrice - referenceSpot) / referenceSpot))
          : Infinity;
        if (!referenceSpot || spotValues.length !== rows.length ||
            uniqueSpots.length !== spotValues.length || nearestStrikeDistance > 0.03) {
          return json({
            ok: false, provider: "UPSTOX", underlying,
            error: "OPTION_CHAIN_SPOT_STRIKE_MISMATCH",
            reason: "Underlying spot is missing/inconsistent or no strike is within 3% of spot.",
            receivedSpotRange: spotValues.length
              ? { min: Math.min(...spotValues), max: Math.max(...spotValues) } : null,
            nearestStrikeDistancePct: Number.isFinite(nearestStrikeDistance)
              ? Number((nearestStrikeDistance * 100).toFixed(2)) : null
          }, 502, headers);
        }
        const totalCallOi = rows.reduce((sum, row) => sum + row.call.oi, 0);
        const totalPutOi = rows.reduce((sum, row) => sum + row.put.oi, 0);
        return json({
          ok: true,
          provider: "UPSTOX",
          underlying,
          expiry: rows[0]?.expiry || expiry,
          receivedAt: new Date().toISOString(),
          totals: {
            callOi: totalCallOi,
            putOi: totalPutOi,
            pcr: totalCallOi > 0 ? totalPutOi / totalCallOi : null
          },
          data: rows
        }, 200, headers);
      } catch {
        return json({ ok: false, provider: "UPSTOX", error: "UPSTREAM_UNAVAILABLE" }, 502, headers);
      }
    }

    // Legacy hardcoded heavyweight weights are intentionally disabled.
    // Signals must wait until verified official constituent files are integrated.
    if (url.pathname === "/api/heavyweights") {
      return json({
        ok: false,
        provider: "UPSTOX",
        error: "OFFICIAL_CONSTITUENT_DATA_NOT_READY",
        status: "BREADTH NOT READY",
        message: "Hardcoded constituent weights are disabled; no breadth confirmation is issued."
      }, 503, headers);
    }

    // Resolve the nearest unexpired NIFTY futures contract and return its real traded-volume candles.
    // Futures are used only as a volume/VWAP confirmation feed; the index remains the signal price reference.
    if (url.pathname === "/api/nifty-future-candles") {
      if (!env.UPSTOX_ACCESS_TOKEN) {
        return json({ ok: false, provider: "UPSTOX", error: "TOKEN_NOT_CONFIGURED" }, 503, headers);
      }
      const interval = url.searchParams.get("interval") || "5";
      if (!/^([1-9]|1[0-5])$/.test(interval)) {
        return json({ ok: false, error: "INVALID_CANDLE_INTERVAL", supported: "1-15 minutes" }, 400, headers);
      }
      try {
        // Try the complete BOD master first, then the NSE-only BOD file.
        // Some CDN edges deny Cloudflare Worker default fetch headers; use a normal browser-like request.
        const masterHeaders = {
          "Accept": "application/json, text/plain, */*",
          "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
          "Referer": "https://upstox.com/developer/api-documentation/instruments/"
        };
        let masterPayload = null;
        let masterStatus = 0;
        let masterError = "";
        for (const masterUrl of [
          "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz",
          "https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz"
        ]) {
          try {
            const masterResponse = await fetch(masterUrl, { headers: masterHeaders });
            masterStatus = masterResponse.status;
            if (!masterResponse.ok) {
              masterError = (await masterResponse.text()).slice(0, 160);
              continue;
            }
            masterPayload = await parseInstrumentMasterResponse(masterResponse);
            if (Array.isArray(masterPayload) || Array.isArray(masterPayload?.data)) break;
            masterPayload = null;
            masterError = "UNEXPECTED_INSTRUMENT_MASTER_FORMAT";
          } catch (error) {
            masterError = String(error?.message || error).slice(0, 160);
          }
        }
        if (!masterPayload) {
          throw new Error("INSTRUMENT_MASTER_UNAVAILABLE_HTTP_" + masterStatus + (masterError ? "_" + masterError : ""));
        }
        const instruments = Array.isArray(masterPayload) ? masterPayload :
          Array.isArray(masterPayload?.data) ? masterPayload.data : [];
        const now = Date.now();
        const contracts = instruments.filter(item =>
          item?.segment === "NSE_FO" &&
          item?.instrument_type === "FUT" &&
          item?.underlying_symbol === "NIFTY" &&
          Number(item?.expiry) >= now &&
          typeof item?.instrument_key === "string"
        ).sort((a, b) => Number(a.expiry) - Number(b.expiry));
        const contract = contracts[0];
        if (!contract) throw new Error("NIFTY_FUTURE_CONTRACT_NOT_FOUND");

        const today = istDateString(new Date());
        const fromDate = subtractCalendarDays(today, 29);
        const encodedKey = encodeURIComponent(contract.instrument_key);
        const historicalUrl = "https://api.upstox.com/v3/historical-candle/" +
          encodedKey + "/minutes/" + interval + "/" + today + "/" + fromDate;
        const intradayUrl = "https://api.upstox.com/v3/historical-candle/intraday/" +
          encodedKey + "/minutes/" + interval;
        const authHeaders = {
          "Accept": "application/json",
          "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN
        };
        const [historicalResponse, intradayResponse] = await Promise.all([
          fetch(historicalUrl, { headers: authHeaders }),
          fetch(intradayUrl, { headers: authHeaders })
        ]);
        const historicalData = await historicalResponse.json().catch(() => ({}));
        const intradayData = await intradayResponse.json().catch(() => ({}));
        if (!historicalResponse.ok || !intradayResponse.ok) {
          return json({
            ok: false,
            provider: "UPSTOX",
            error: "NIFTY_FUTURE_CANDLE_REQUEST_FAILED",
            historicalStatus: historicalResponse.status,
            intradayStatus: intradayResponse.status,
            details: !historicalResponse.ok ? historicalData : intradayData
          }, 502, headers);
        }
        const historicalCandles = historicalData?.data?.candles || [];
        const intradayCandles = intradayData?.data?.candles || [];
        const candleMap = new Map();
        for (const candle of [...historicalCandles, ...intradayCandles]) {
          if (Array.isArray(candle) && candle.length >= 6 && candle[0]) {
            candleMap.set(String(candle[0]), candle);
          }
        }
        const candles = Array.from(candleMap.values()).sort(
          (a, b) => new Date(a[0]).getTime() - new Date(b[0]).getTime()
        );
        const volumeCandleCount = candles.filter(c => Number(c[5]) > 0).length;
        return json({
          ok: true,
          provider: "UPSTOX",
          source: "NIFTY_NEAREST_FUTURE",
          instrumentKey: contract.instrument_key,
          tradingSymbol: contract.trading_symbol || "NIFTY FUT",
          expiry: new Date(Number(contract.expiry)).toISOString(),
          interval: Number(interval),
          receivedAt: new Date().toISOString(),
          candleCount: candles.length,
          volumeCandleCount,
          data: { status: "success", data: { candles } }
        }, 200, headers);
      } catch (error) {
        return json({
          ok: false,
          provider: "UPSTOX",
          error: "NIFTY_FUTURE_DATA_UNAVAILABLE",
          details: String(error?.message || error).slice(0, 180)
        }, 502, headers);
      }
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

      // Fetch up to one month of 1–15 minute history (or one quarter for larger intervals),
      // then merge today's intraday candles. This keeps the chart populated when the market is closed.
      const today = istDateString(new Date());
      const lookbackDays = Number(interval) <= 15 ? 29 : 89;
      const fromDate = subtractCalendarDays(today, lookbackDays);
      const encodedKey = encodeURIComponent(instrumentKey);
      const historicalUrl = "https://api.upstox.com/v3/historical-candle/" +
        encodedKey + "/minutes/" + interval + "/" + today + "/" + fromDate;
      const intradayUrl = "https://api.upstox.com/v3/historical-candle/intraday/" +
        encodedKey + "/minutes/" + interval;

      try {
        const authHeaders = {
          "Accept": "application/json",
          "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN
        };
        const [historicalResponse, intradayResponse] = await Promise.all([
          fetch(historicalUrl, { method: "GET", headers: authHeaders }),
          fetch(intradayUrl, { method: "GET", headers: authHeaders })
        ]);

        const historicalBody = await historicalResponse.text();
        let historicalData;
        try { historicalData = JSON.parse(historicalBody); }
        catch { historicalData = { message: "Unexpected historical response from Upstox." }; }

        if (!historicalResponse.ok) {
          return json({
            ok: false,
            provider: "UPSTOX",
            upstreamStatus: historicalResponse.status,
            error: "UPSTOX_HISTORICAL_CANDLE_REQUEST_FAILED",
            details: historicalData
          }, historicalResponse.status >= 400 && historicalResponse.status < 600 ? historicalResponse.status : 502, headers);
        }

        const intradayBody = await intradayResponse.text();
        let intradayData;
        try { intradayData = JSON.parse(intradayBody); }
        catch { intradayData = { message: "Unexpected intraday response from Upstox." }; }

        if (!intradayResponse.ok) {
          return json({
            ok: false,
            provider: "UPSTOX",
            upstreamStatus: intradayResponse.status,
            error: "UPSTOX_INTRADAY_CANDLE_REQUEST_FAILED",
            details: intradayData
          }, intradayResponse.status >= 400 && intradayResponse.status < 600 ? intradayResponse.status : 502, headers);
        }

        const historicalCandles = historicalData?.data?.candles || [];
        const intradayCandles = intradayData?.data?.candles || [];
        const candleMap = new Map();
        for (const candle of [...historicalCandles, ...intradayCandles]) {
          if (Array.isArray(candle) && candle.length >= 5 && candle[0]) {
            candleMap.set(String(candle[0]), candle);
          }
        }
        const candles = Array.from(candleMap.values()).sort(
          (a, b) => new Date(a[0]).getTime() - new Date(b[0]).getTime()
        );

        return json({
          ok: true,
          provider: "UPSTOX",
          interval: Number(interval),
          instrumentKey,
          receivedAt: new Date().toISOString(),
          source: "HISTORICAL_PLUS_INTRADAY",
          historyFrom: fromDate,
          historyTo: today,
          data: {
            status: "success",
            data: { candles }
          },
          candleCount: candles.length,
          historicalCandleCount: historicalCandles.length,
          intradayCandleCount: intradayCandles.length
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
