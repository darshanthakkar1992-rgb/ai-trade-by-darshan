import { intradayCandleCacheTtlSeconds } from "./candle-cache-policy.mjs";
import { handleAssistantMcpRequest, sanitizeAssistantHealth } from "./assistant-mcp.mjs";
import { runBackgroundSignalScan } from "./background-signal-engine.mjs";
import "./public/market-math.js";
import "./public/multi-market-config.js";
import "./public/dashboard-market-levels.js";
import "./public/multi-index-price-action.js";
import "./public/multi-index-breadth.js";
import "./public/multi-index-option-engine.js";
import "./public/multi-market-scanner.js";

/**
 * AI TRADE BY DARSHAN — Cloudflare Worker
 * Read-only Upstox market-data proxy. Never places orders.
 *
 * Required Worker secrets: UPSTOX_ACCESS_TOKEN, APP_PASSWORD, SESSION_SECRET
 * Private owner login uses a signed 8-hour session and a SQLite Durable Object limiter.
 * APP_PASSWORD must be at least 12 bytes; SESSION_SECRET must be at least 32 bytes.
 * Optional vars: APP_ORIGIN (defaults to the published GitHub Pages origin)
 */
const DEFAULT_ORIGIN = "https://ai-trade-by-darshan-server.darshanthakkar1992.workers.dev";

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = new Set([
    env.APP_ORIGIN || DEFAULT_ORIGIN,
    "https://ai-trade-by-darshan-server.darshanthakkar1992.workers.dev",
    "https://darshanthakkar1992-rgb.github.io",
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

function normalizeInstrumentIdentity(value) {
  return String(value || "").trim().replace(/:/g, "|").toUpperCase();
}

// Upstox V3 quote objects are keyed by EXCHANGE:TRADING_SYMBOL, while the
// instrument master stores EXCHANGE|TRADING_SYMBOL. Match the documented
// instrument_token first; only fall back to a normalized response-object key.
function findQuoteForInstrumentKey(quoteData, instrumentKey) {
  const expected = normalizeInstrumentIdentity(instrumentKey);
  if (!expected || !quoteData || typeof quoteData !== "object") return null;
  if (quoteData[instrumentKey]) return quoteData[instrumentKey];
  for (const [responseKey, quote] of Object.entries(quoteData)) {
    const returnedInstrument = quote?.instrument_token || quote?.instrument_key;
    const candidate = normalizeInstrumentIdentity(returnedInstrument || responseKey);
    if (candidate === expected) return quote;
  }
  return null;
}

// Upstox documents a 30-minute standard-API limit window. On HTTP 429,
// stop further upstream REST calls in this Worker isolate until that window
// can safely reset; never turn a rate-limit response into a retry storm.
let upstreamRateLimitUntil = 0;
// Serialize all Upstox REST traffic through this Worker isolate and keep a
// conservative gap between requests across candles, options, futures and quotes.
let upstreamNextRequestAt = 0;
const UPSTREAM_MIN_GAP_MS = 250;

function rateLimitRetrySeconds(now = Date.now()) {
  return Math.max(0, Math.ceil((upstreamRateLimitUntil - now) / 1000));
}

function makeUpstreamRateLimitResponse() {
  const retryAfter = Math.max(1, rateLimitRetrySeconds());
  return new Response(JSON.stringify({
    status: "error",
    error: "UPSTOX_RATE_LIMITED",
    retryAfterSeconds: retryAfter
  }), {
    status: 429,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Retry-After": String(retryAfter)
    }
  });
}

function isUpstoxApiRequest(input) {
  try {
    const requestUrl = typeof input === "string" ? input : input.url;
    return new URL(requestUrl).hostname === "api.upstox.com";
  } catch (_) {
    return false;
  }
}

async function fetchUpstream(input, init = {}, timeoutMs = 15000) {
  const isUpstoxApi = isUpstoxApiRequest(input);
  if (!isUpstoxApi) {
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    return fetch(input, signal ? { ...init, signal } : init);
  }

  // Reserve a paced slot synchronously without a module-global Promise mutex.
  // Cloudflare may reuse an isolate across requests, but request-scoped Promises
  // must never be awaited by a different request.
  if (upstreamRateLimitUntil > Date.now()) return makeUpstreamRateLimitResponse();
  const now = Date.now();
  const slotAt = Math.max(now, upstreamNextRequestAt);
  upstreamNextRequestAt = slotAt + UPSTREAM_MIN_GAP_MS;
  const waitMs = Math.max(0, slotAt - now);
  if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
  if (upstreamRateLimitUntil > Date.now()) return makeUpstreamRateLimitResponse();

  const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  const response = await fetch(input, signal ? { ...init, signal } : init);
  if (response.status === 429) {
    const suggested = Number(response.headers.get("Retry-After"));
    const cooldownSeconds = Number.isFinite(suggested) && suggested > 0
      ? Math.max(60, Math.min(1800, suggested)) : 1800;
    upstreamRateLimitUntil = Math.max(upstreamRateLimitUntil, Date.now() + cooldownSeconds * 1000);
  }
  return response;
}

// Historical candles do not need to be downloaded on every live refresh.
// Intraday candles are fetched fresh and overwrite same-timestamp history
// when the combined snapshot is assembled.
async function fetchHistoricalCandleCached(input, init = {}, timeoutMs = 15000) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  if (!cache) return fetchUpstream(input, init, timeoutMs);
  const cacheKey = new Request(
    "https://ai-trade-by-darshan.internal/upstream-history-cache/" +
    encodeURIComponent(String(input))
  );
  try {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  } catch (_) {}
  const response = await fetchUpstream(input, init, timeoutMs);
  if (response.ok) {
    try {
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "public, max-age=900");
      await cache.put(cacheKey, new Response(response.clone().body, {
        status: response.status,
        statusText: response.statusText,
        headers
      }));
    } catch (_) {
      // A cache failure must never invalidate a fresh upstream response.
    }
  }
  return response;
}

// Short edge cache for intraday candles. The same index/timeframe can be
// requested by the scanner and chart at nearly the same moment; share a
// fresh response rather than spending the Upstox quota twice.
async function fetchIntradayCandleCached(input, init = {}, timeoutMs = 15000, cacheTtlSeconds = 15) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  if (!cache) return fetchUpstream(input, init, timeoutMs);
  const cacheKey = new Request(
    "https://ai-trade-by-darshan.internal/upstream-intraday-cache/" +
    encodeURIComponent(String(input))
  );
  try {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  } catch (_) {}
  const response = await fetchUpstream(input, init, timeoutMs);
  if (response.ok) {
    try {
      const headers = new Headers(response.headers);
      const safeTtl = Number.isFinite(Number(cacheTtlSeconds))
        ? Math.max(1, Math.min(900, Math.trunc(Number(cacheTtlSeconds)))) : 15;
      headers.set("Cache-Control", "public, max-age=" + safeTtl);
      await cache.put(cacheKey, new Response(response.clone().body, {
        status: response.status,
        statusText: response.statusText,
        headers
      }));
    } catch (_) {
      // Do not fail a fresh response if the edge cache is unavailable.
    }
  }
  return response;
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
function parseBseConstituents(payload, expectedIndexCode) {
  let parsed = payload;
  if (typeof payload === "string") {
    try { parsed = JSON.parse(payload); }
    catch { parsed = null; }
  }
  const table = Array.isArray(parsed?.Table) ? parsed.Table :
    Array.isArray(parsed?.table) ? parsed.table : [];
  if (!table.length) return { valid: false, reason: "BSE_CONSTITUENT_TABLE_EMPTY" };
  const rows = table.map(row => ({
    company: String(row?.SCRIPNAME || "").trim(),
    scripCode: String(row?.SCRIP_CODE || "").trim(),
    indexCode: String(row?.index_Code || "").trim(),
    transDate: String(row?.TransDate || "").trim()
  }));
  if (rows.some(row => !row.company || !/^\d{5,6}$/.test(row.scripCode) ||
      row.indexCode !== String(expectedIndexCode))) {
    return { valid: false, reason: "BSE_CONSTITUENT_IDENTITY_MISMATCH" };
  }
  const dates = [...new Set(rows.map(row => row.transDate.slice(0, 10)))];
  if (dates.length !== 1 || !/^\d{4}-\d{2}-\d{2}$/.test(dates[0])) {
    return { valid: false, reason: "BSE_CONSTITUENT_ASOF_MISMATCH" };
  }
  const asOf = new Date(dates[0] + "T00:00:00+05:30");
  if (!Number.isFinite(asOf.getTime())) {
    return { valid: false, reason: "BSE_CONSTITUENT_ASOF_INVALID" };
  }
  return {
    valid: true,
    rows: rows.map(row => ({ company: row.company, scripCode: row.scripCode })),
    asOf: asOf.toISOString(),
    memberCount: rows.length
  };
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

// Resolve the nearest listed expiries without assuming every index has weekly contracts.
function resolveIndexOptionExpirySelectors(indexId, availableExpiries) {
  const byMonth = new Map();
  for (const date of availableExpiries) {
    const month = date.slice(0, 7);
    if (!byMonth.has(month)) byMonth.set(month, []);
    byMonth.get(month).push(date);
  }
  const monthExpiries = [...byMonth.values()].map(dates => dates[dates.length - 1]);
  const monthEndSet = new Set(monthExpiries);
  const weeklyExpiries = availableExpiries.filter(date => !monthEndSet.has(date));
  // SEBI allows one weekly benchmark index per exchange: NIFTY on NSE and
  // SENSEX on BSE. Other supported indices are monthly-only and use their
  // nearest listed monthly dates for the legacy week selector aliases.
  const weeklyBenchmarkIndexes = new Set(["NIFTY", "SENSEX"]);
  const selectorExpiries = weeklyBenchmarkIndexes.has(indexId)
    ? availableExpiries
    : weeklyExpiries.length ? weeklyExpiries : availableExpiries;
  return {
    nearest_expiry: availableExpiries[0],
    next_expiry: availableExpiries[1],
    third_expiry: availableExpiries[2],
    current_week: selectorExpiries[0],
    next_week: selectorExpiries[1],
    far_week: selectorExpiries[2],
    current_month: monthExpiries[0],
    next_month: monthExpiries[1],
    far_month: monthExpiries[2]
  };
}

// Share a compact exchange-specific instrument snapshot across concurrent requests
// in the same Worker isolate. Never load Upstox's much larger complete master here.
const exchangeMasterMemory = new Map();
const exchangeMasterInFlight = new Map();

async function loadExchangeInstrumentMaster(exchange) {
  if (!["NSE", "BSE"].includes(exchange)) {
    throw new Error("UNSUPPORTED_INSTRUMENT_MASTER_EXCHANGE");
  }
  const now = Date.now();
  const memoryEntry = exchangeMasterMemory.get(exchange);
  if (memoryEntry && memoryEntry.expiresAt > now) return memoryEntry.rows;

  // Several routes can need the same exchange master during app startup
  // (index overview, market status, chart candles and scanner). Share one
  // in-flight download/parse per exchange instead of duplicating it.
  const pending = exchangeMasterInFlight.get(exchange);
  if (pending) return pending;

  const loadPromise = (async () => {
    const cache = typeof caches !== "undefined" ? caches.default : null;
    const cacheKey = new Request(
      "https://ai-trade-by-darshan.internal/compact-instrument-master-v5-" + exchange
    );
    let rows = null;

    if (cache) {
      try {
        const cached = await cache.match(cacheKey);
        if (cached) {
          const payload = await cached.json();
          if (Array.isArray(payload)) rows = payload;
        }
      } catch {
        rows = null;
      }
    }

    if (!rows) {
      const masterHeaders = {
        "Accept": "application/json, text/plain, */*",
        "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
        "Referer": "https://upstox.com/developer/api-documentation/instruments/"
      };
      const response = await fetchUpstream(
        "https://assets.upstox.com/market-quote/instruments/exchange/" + exchange + ".json.gz",
        { headers: masterHeaders }, 25000
      );
      if (!response.ok) {
        throw new Error("EXCHANGE_INSTRUMENT_MASTER_UNAVAILABLE_HTTP_" + response.status);
      }
      const parsed = await parseInstrumentMasterResponse(response);
      const sourceRows = Array.isArray(parsed) ? parsed : parsed?.data;
      if (!Array.isArray(sourceRows)) throw new Error("INVALID_INSTRUMENT_MASTER");

      const indexRows = [];
      const equityRows = [];
      const optionRows = [];
      const indexKeys = new Set();

      for (const row of sourceRows) {
        const segment = String(row?.segment || "").toUpperCase();
        if (segment === exchange + "_INDEX" && typeof row?.instrument_key === "string") {
          const compact = {
            segment,
            instrument_key: row.instrument_key,
            trading_symbol: row.trading_symbol || null,
            name: row.name || null,
            short_name: row.short_name || null,
            underlying_symbol: row.underlying_symbol || null
          };
          indexRows.push(compact);
          indexKeys.add(row.instrument_key);
        } else if (segment === exchange + "_EQ" && typeof row?.instrument_key === "string") {
          equityRows.push({
            segment,
            instrument_key: row.instrument_key,
            trading_symbol: row.trading_symbol || null,
            exchange_token: row.exchange_token == null ? null : String(row.exchange_token)
          });
        }
      }

      for (const row of sourceRows) {
        if (String(row?.segment || "").toUpperCase() !== exchange + "_FO" ||
            !indexKeys.has(row?.underlying_key) ||
            typeof row?.instrument_key !== "string") continue;
        const instrumentType = String(row?.instrument_type || row?.option_type || "").toUpperCase();
        if (!["FUT", "CE", "PE"].includes(instrumentType)) continue;
        optionRows.push({
          segment: exchange + "_FO",
          instrument_key: row.instrument_key,
          trading_symbol: row.trading_symbol || null,
          instrument_type: instrumentType,
          option_type: row.option_type || null,
          underlying_type: row.underlying_type || null,
          underlying_key: row.underlying_key,
          underlying_symbol: row.underlying_symbol || null,
          expiry: row.expiry,
          lot_size: Number.isFinite(Number(row.lot_size)) && Number(row.lot_size) > 0
            ? Number(row.lot_size) : null
        });
      }

      rows = [...indexRows, ...equityRows, ...optionRows];
      if (rows.length < indexRows.length + equityRows.length ||
          indexRows.length === 0 || equityRows.length === 0) {
        throw new Error("COMPACT_INSTRUMENT_MASTER_INCOMPLETE");
      }

      if (cache) {
        try {
          await cache.put(cacheKey, new Response(JSON.stringify(rows), {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "public, max-age=1800"
            }
          }));
        } catch {
          // In-memory sharing still protects concurrent calls if edge cache write fails.
        }
      }
    }

    exchangeMasterMemory.set(exchange, {
      rows,
      expiresAt: Date.now() + 15 * 60 * 1000
    });
    return rows;
  })();
  exchangeMasterInFlight.set(exchange, loadPromise);
  try {
    return await loadPromise;
  } finally {
    if (exchangeMasterInFlight.get(exchange) === loadPromise) {
      exchangeMasterInFlight.delete(exchange);
    }
  }
}


// Resolve the six supported index instruments from the official exchange masters.
// Never hardcode a guessed Upstox instrument key into the unattended collector.
const BACKGROUND_INDEX_DEFINITIONS = [
  { id: "NIFTY", exchange: "NSE", aliases: ["Nifty 50", "NIFTY 50"] },
  { id: "BANKNIFTY", exchange: "NSE", aliases: ["Nifty Bank", "NIFTY BANK", "BANKNIFTY"] },
  { id: "FINNIFTY", exchange: "NSE", aliases: ["Nifty Financial Services", "NIFTY FIN SERVICE", "FINNIFTY"] },
  { id: "MIDCPNIFTY", exchange: "NSE", aliases: ["Nifty Midcap Select", "NIFTY MID SELECT", "MIDCPNIFTY"] },
  { id: "SENSEX", exchange: "BSE", aliases: ["SENSEX", "BSE SENSEX"] },
  { id: "BANKEX", exchange: "BSE", aliases: ["BANKEX", "BSE BANKEX"] }
];

async function resolveBackgroundIndexKeys() {
  const [nseRows, bseRows] = await Promise.all([
    loadExchangeInstrumentMaster("NSE"),
    loadExchangeInstrumentMaster("BSE")
  ]);
  const byExchange = { NSE: nseRows, BSE: bseRows };
  const normalize = value => String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  const resolved = [];
  for (const index of BACKGROUND_INDEX_DEFINITIONS) {
    const aliases = new Set(index.aliases.map(normalize));
    const matches = byExchange[index.exchange].filter(row =>
      String(row?.segment || "").toUpperCase() === index.exchange + "_INDEX" &&
      typeof row?.instrument_key === "string" &&
      [row.trading_symbol, row.name, row.short_name, row.underlying_symbol]
        .some(value => aliases.has(normalize(value)))
    );
    if (matches.length !== 1) {
      throw new Error(index.id + (matches.length ? "_INSTRUMENT_AMBIGUOUS" : "_INSTRUMENT_NOT_FOUND"));
    }
    resolved.push(matches[0].instrument_key);
  }
  if (new Set(resolved).size !== BACKGROUND_INDEX_DEFINITIONS.length) {
    throw new Error("BACKGROUND_INDEX_INSTRUMENT_KEYS_NOT_UNIQUE");
  }
  return resolved;
}

const AUTH_COOKIE = "ATBD_SESSION";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

function base64UrlEncode(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function base64UrlDecode(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error("INVALID_BASE64URL");
  }
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sha256Bytes(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

function authConfigured(env) {
  return typeof env.APP_PASSWORD === "string" &&
    new TextEncoder().encode(env.APP_PASSWORD).byteLength >= 12 &&
    typeof env.SESSION_SECRET === "string" &&
    new TextEncoder().encode(env.SESSION_SECRET).byteLength >= 32 &&
    Boolean(env.LOGIN_RATE_LIMITER);
}

async function passwordMatches(candidate, expected) {
  const safeCandidate = typeof candidate === "string" && candidate.length <= 1024
    ? candidate : "invalid-password-input";
  const [actualDigest, expectedDigest] = await Promise.all([
    sha256Bytes(safeCandidate),
    sha256Bytes(expected)
  ]);
  const equal = crypto.subtle.timingSafeEqual(actualDigest, expectedDigest);
  return equal && safeCandidate === candidate;
}

async function createSessionToken(secret) {
  const payload = base64UrlEncode(new TextEncoder().encode(JSON.stringify({
    v: 1,
    exp: Date.now() + SESSION_TTL_MS
  })));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = new Uint8Array(await crypto.subtle.sign(
    "HMAC", key, new TextEncoder().encode(payload)
  ));
  return payload + "." + base64UrlEncode(signature);
}

async function hasValidSession(request, env) {
  if (!authConfigured(env)) return false;
  const cookieHeader = request.headers.get("Cookie") || "";
  const cookie = cookieHeader.split(";").map(part => part.trim())
    .find(part => part.startsWith(AUTH_COOKIE + "="));
  if (!cookie) return false;
  const token = cookie.slice(AUTH_COOKIE.length + 1);
  if (token.length > 1024) return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;

  try {
    const payloadBytes = base64UrlDecode(parts[0]);
    const signature = base64UrlDecode(parts[1]);
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes));
    const now = Date.now();
    if (payload?.v !== 1 || !Number.isFinite(payload.exp) ||
        payload.exp <= now || payload.exp > now + SESSION_TTL_MS + 60000) {
      return false;
    }
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(env.SESSION_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify(
      "HMAC", key, signature, new TextEncoder().encode(parts[0])
    );
  } catch {
    return false;
  }
}

function isSameOriginAuthRequest(request, url) {
  const origin = request.headers.get("Origin");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  return origin === url.origin && (!fetchSite || fetchSite === "same-origin");
}

function loginPageResponse() {
  const html = [
    "<!doctype html><html lang='en'><head><meta charset='utf-8'>",
    "<meta name='viewport' content='width=device-width,initial-scale=1'>",
    "<meta name='theme-color' content='#080e1c'>",
    "<title>AI TRADE BY DARSHAN • Private Login</title>",
    "<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:22px;background:#080e1c;color:#e5efff;font:16px/1.5 system-ui,sans-serif}",
    "main{width:min(100%,430px);padding:28px;background:#0d2036;border:1px solid #294563;border-radius:18px;box-shadow:0 18px 60px #0006}",
    "h1{font-size:23px;line-height:1.2;margin:0 0 8px}p{color:#a9bfd8}label{display:block;margin:22px 0 7px;font-weight:650}",
    "input{width:100%;padding:14px;border-radius:9px;border:1px solid #46617f;background:#071426;color:#fff;font-size:16px}",
    "button{width:100%;margin-top:16px;padding:14px;border:0;border-radius:9px;background:#22a6f0;color:#041321;font-weight:800;font-size:16px;cursor:pointer}",
    "#status{min-height:24px;margin-top:12px;color:#ffbf9f;font-size:14px}.sub{font-size:13px;color:#839bb7;margin-top:20px}</style></head>",
    "<body><main><h1>AI TRADE BY DARSHAN</h1>",
    "<p>Private owner login · Live market data · Signal-only mode</p>",
    "<form id='login-form'><label for='password'>Owner password</label>",
    "<input id='password' name='password' type='password' autocomplete='current-password' required maxlength='1024' autofocus>",
    "<button id='submit' type='submit'>SIGN IN</button></form>",
    "<div id='status' role='status' aria-live='polite'></div>",
    "<p class='sub'>Private access only. No broker orders are placed. Session expires automatically after 8 hours.</p>",
    "</main><script>",
    "const form=document.getElementById('login-form');const input=document.getElementById('password');",
    "const statusBox=document.getElementById('status');const button=document.getElementById('submit');",
    "form.addEventListener('submit',async function(event){event.preventDefault();button.disabled=true;button.textContent='CHECKING…';statusBox.textContent='';",
    "try{const response=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:input.value}),cache:'no-store'});",
    "const data=await response.json().catch(()=>({}));if(response.ok&&data.ok){window.location.replace('/');return;}",
    "statusBox.textContent=response.status===429?'Too many attempts. Try again after the cooldown.':response.status===503?'Login is not configured yet. Contact the app owner.':'Password not accepted. Please try again.';",
    "}catch(error){statusBox.textContent='Connection unavailable. Please retry.';}finally{button.disabled=false;button.textContent='SIGN IN';}});",
    "</script></body></html>"
  ].join("");
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY"
    }
  });
}

function sessionCookie(value, maxAge) {
  return AUTH_COOKIE + "=" + value +
    "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" + maxAge;
}

export class LoginRateLimiter {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }
    let body;
    try { body = await request.json(); }
    catch { return new Response("Invalid request", { status: 400 }); }
    const ipHash = String(body?.ipHash || "");
    if (!/^[A-Za-z0-9_-]{40,48}$/.test(ipHash)) {
      return new Response("Invalid limiter key", { status: 400 });
    }

    const now = Date.now();
    const sql = this.state.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS auth_attempts (scope TEXT PRIMARY KEY, window_start INTEGER NOT NULL, attempt_count INTEGER NOT NULL)");
    sql.exec("DELETE FROM auth_attempts WHERE window_start < ?", now - 2 * LOGIN_WINDOW_MS);

    const buckets = [
      { scope: "global", limit: 30 },
      { scope: "ip:" + ipHash, limit: 5 }
    ];
    const current = buckets.map(bucket => {
      const row = sql.exec(
        "SELECT window_start, attempt_count FROM auth_attempts WHERE scope = ?",
        bucket.scope
      ).toArray()[0];
      const fresh = row && now - Number(row.window_start) < LOGIN_WINDOW_MS;
      const count = fresh ? Number(row.attempt_count) : 0;
      return { ...bucket, row, count, fresh };
    });
    const blocked = current.filter(bucket => bucket.count >= bucket.limit);
    if (blocked.length) {
      const retryAfter = Math.max(1, ...blocked.map(bucket =>
        Math.ceil((Number(bucket.row.window_start) + LOGIN_WINDOW_MS - now) / 1000)
      ));
      return new Response(JSON.stringify({ allowed: false, retryAfter }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": String(retryAfter) }
      });
    }
    for (const bucket of current) {
      if (!bucket.fresh) {
        sql.exec(
          "INSERT OR REPLACE INTO auth_attempts (scope, window_start, attempt_count) VALUES (?, ?, 1)",
          bucket.scope, now
        );
      } else {
        sql.exec(
          "UPDATE auth_attempts SET attempt_count = attempt_count + 1 WHERE scope = ?",
          bucket.scope
        );
      }
    }
    return new Response(JSON.stringify({ allowed: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }
}


// Server-side Upstox V3 relay. The browser connects only to this authenticated
// Worker endpoint; the Upstox access token and one-time redirect URL stay server-side.
// The upstream socket remains active for a signed-in dashboard session lease, even without browser clients.
const MARKET_FEED_SESSION_LEASE_MS = 8 * 60 * 60 * 1000; // Renewed by valid index and option LTPC subscriptions.
const MARKET_FEED_CONNECT_TIMEOUT_MS = 15000; // Retry a socket handshake that never reaches OPEN.
const MARKET_FEED_MAX_LTPC_INSTRUMENTS = 5000;
const MARKET_FEED_SUBSCRIPTION_BATCH_SIZE = 250;
const BACKGROUND_SCAN_LOCK_MS = 4 * 60 * 1000;
const BACKGROUND_BROWSER_HEARTBEAT_TTL_MS = 90 * 1000;
const BACKGROUND_INDEXES = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"]);
const BACKGROUND_INTERVALS = new Set([1, 2, 3, 5, 10, 15, 30, 60, 120, 240]);

function compactStoredBackgroundRow(row) {
  if (!row || !BACKGROUND_INDEXES.has(row.index) || !BACKGROUND_INTERVALS.has(Number(row.interval))) return null;
  const numberOrNull = value => typeof value === "number" && Number.isFinite(value) ? value : null;
  const analysis = row.optionAnalysis && typeof row.optionAnalysis === "object" ? row.optionAnalysis : null;
  const contract = analysis?.contract && typeof analysis.contract === "object" ? {
    strikePrice: numberOrNull(analysis.contract.strikePrice),
    optionType: ["CE", "PE"].includes(analysis.contract.optionType) ? analysis.contract.optionType : null,
    expiry: /^\d{4}-\d{2}-\d{2}$/.test(String(analysis.contract.expiry || "")) ? analysis.contract.expiry : null
  } : null;
  const plan = analysis?.underlyingPlan && typeof analysis.underlyingPlan === "object" ? {
    entry: numberOrNull(analysis.underlyingPlan.entry),
    stopLoss: numberOrNull(analysis.underlyingPlan.stopLoss),
    target: numberOrNull(analysis.underlyingPlan.target),
    riskPct: numberOrNull(analysis.underlyingPlan.riskPct),
    rewardRisk: numberOrNull(analysis.underlyingPlan.rewardRisk)
  } : null;
  return {
    index: row.index,
    interval: Number(row.interval),
    status: String(row.status || "DATA NOT READY").slice(0, 80),
    rsi: numberOrNull(row.rsi),
    close: numberOrNull(row.close),
    candleCount: numberOrNull(row.candleCount),
    lastCandleAt: typeof row.lastCandleAt === "string" ? row.lastCandleAt : null,
    reason: typeof row.reason === "string" ? row.reason.slice(0, 180) : null,
    optionStatus: String(row.optionStatus || "OPTIONS NOT READY").slice(0, 180),
    futuresStatus: String(row.futuresStatus || "FUTURES DATA NOT READY").slice(0, 180),
    breadthStatus: String(row.breadthStatus || "BREADTH NOT READY").slice(0, 180),
    breadthValid: typeof row.breadthValid === "boolean" ? row.breadthValid : null,
    breadthMode: typeof row.breadthMode === "string" ? row.breadthMode.slice(0, 60) : null,
    breadthSignalGrade: row.breadthSignalGrade === true,
    signalStatus: String(row.signalStatus || "WAIT").slice(0, 180),
    selectedContract: String(row.selectedContract || "--").slice(0, 240),
    optionAnalysis: analysis ? {
      action: String(analysis.action || "WAIT").slice(0, 40),
      reason: typeof analysis.reason === "string" ? analysis.reason.slice(0, 180) : null,
      side: ["BULLISH", "BEARISH"].includes(analysis.side) ? analysis.side : null,
      optionType: ["CE", "PE"].includes(analysis.optionType) ? analysis.optionType : null,
      validatedAt: typeof analysis.validatedAt === "string" ? analysis.validatedAt : null,
      confirmationScore: numberOrNull(analysis.confirmationScore),
      contract,
      underlyingPlan: plan
    } : null
  };
}

function sanitizeStoredBackgroundScan(value) {
  if (!value || value.schemaVersion !== 1 || value.ok !== true ||
      value.status !== "COMPLETED" || !Array.isArray(value.rows) || value.rows.length !== 60 ||
      !Array.isArray(value.signals) || value.signals.length > 60) return null;
  const startedAt = Date.parse(value.startedAt || "");
  const generatedAt = Date.parse(value.generatedAt || "");
  if (!Number.isFinite(startedAt) || !Number.isFinite(generatedAt) ||
      generatedAt < startedAt - 30000 || generatedAt > Date.now() + 30000) return null;
  const rows = value.rows.map(compactStoredBackgroundRow);
  if (rows.some(row => !row)) return null;
  const keys = new Set(rows.map(row => row.index + "|" + row.interval));
  if (keys.size !== 60 || BACKGROUND_INDEXES.size * BACKGROUND_INTERVALS.size !== 60 ||
      [...BACKGROUND_INDEXES].some(index =>
        [...BACKGROUND_INTERVALS].some(interval => !keys.has(index + "|" + interval)))) return null;
  const signals = value.signals.map(compactStoredBackgroundRow);
  if (signals.some(row => !row || !["BUY CE", "BUY PE"].includes(row.signalStatus) ||
      row.optionAnalysis?.action !== "PRELIMINARY_CANDIDATE" ||
      !row.optionAnalysis.validatedAt)) return null;
  return {
    schemaVersion: 1,
    ok: true,
    status: "COMPLETED",
    startedAt: new Date(startedAt).toISOString(),
    generatedAt: new Date(generatedAt).toISOString(),
    signalTtlMs: 120000,
    indexCount: 6,
    timeframeCount: 10,
    rowCount: 60,
    validTechnicalRows: Math.max(0, Math.min(60, Number(value.validTechnicalRows) || 0)),
    weightedBreadthReady: Math.max(0, Math.min(6, Number(value.weightedBreadthReady) || 0)),
    signalCount: signals.length,
    summary: {
      buyCe: signals.filter(row => row.signalStatus === "BUY CE").length,
      buyPe: signals.filter(row => row.signalStatus === "BUY PE").length,
      waiting: rows.filter(row => String(row.signalStatus).startsWith("WAIT")).length,
      dataNotReady: rows.filter(row => row.status === "DATA NOT READY").length
    },
    signals,
    rows
  };
}

let backgroundScanRunning = false;

export class MarketFeedRelay {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.upstreamSocket = null;
    this.connecting = null;
    this.instrumentKeys = [];
    this.subscribedKeys = new Set();
    this.keysLoaded = false;
    this.feedLeaseUntil = 0;
    this.upstreamConnectedAt = 0;
    this.collectorEnabled = false;
    this.lastMessageAt = 0;
    this.lastPersistedMessageAt = 0;
    this.scannerCoordinationTail = Promise.resolve();
  }

  async withScannerCoordinationLock(callback) {
    const previous = this.scannerCoordinationTail;
    let release;
    this.scannerCoordinationTail = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      return await callback();
    } finally {
      release();
    }
  }

  async loadKeys() {
    if (this.keysLoaded) return;
    const [stored, savedLease, savedCollector, savedMessageAt] = await Promise.all([
      this.state.storage.get("instrumentKeys"),
      this.state.storage.get("feedLeaseUntil"),
      this.state.storage.get("collectorEnabled"),
      this.state.storage.get("lastFeedMessageAt")
    ]);
    this.instrumentKeys = Array.isArray(stored) ? stored : [];
    this.feedLeaseUntil = Number(savedLease) || 0;
    this.collectorEnabled = savedCollector === true;
    this.lastMessageAt = Number(savedMessageAt) || 0;
    this.lastPersistedMessageAt = this.lastMessageAt;
    this.keysLoaded = true;
  }

  async fetch(request) {
    const internalUrl = new URL(request.url);
    if (request.method === "POST" && internalUrl.pathname === "/internal/collector/start") {
      await this.loadKeys();
      let payload;
      try { payload = await request.json(); }
      catch { return json({ ok: false, error: "INVALID_COLLECTOR_REQUEST" }, 400); }
      const keys = payload?.instrumentKeys;
      const validKeys = Array.isArray(keys) && keys.length === 6 &&
        new Set(keys).size === 6 &&
        keys.every(key => typeof key === "string" &&
          ((key.startsWith("NSE_INDEX|") && /^[A-Za-z0-9 _-]{2,80}$/.test(key.slice(10))) ||
           (key.startsWith("BSE_INDEX|") && /^[A-Za-z0-9 _-]{2,80}$/.test(key.slice(10))))) &&
        keys.filter(key => key.startsWith("NSE_INDEX|")).length === 4 &&
        keys.filter(key => key.startsWith("BSE_INDEX|")).length === 2;
      if (!validKeys) return json({ ok: false, error: "INVALID_COLLECTOR_INSTRUMENT_SET" }, 400);
      this.instrumentKeys = [...keys];
      this.collectorEnabled = true;
      await this.state.storage.put("instrumentKeys", this.instrumentKeys);
      await this.state.storage.put("collectorEnabled", true);
      try {
        await this.ensureUpstream();
        this.sendSubscription(this.instrumentKeys);
      } catch {
        // The connect watchdog / alarm retry path keeps the private collector recoverable.
      }
      // The socket open event owns the 14-minute recycle alarm. Do not replace
      // the connect watchdog while the Upstox handshake is still in progress.
      return json({ ok: true, collectorEnabled: true, indexCount: 6 }, 200);
    }
    if (request.method === "GET" && internalUrl.pathname === "/internal/collector/status") {
      await this.loadKeys();
      const lastMessageAgeMs = this.lastMessageAt > 0 ? Math.max(0, Date.now() - this.lastMessageAt) : null;
      return json({
        enabled: this.collectorEnabled,
        connected: Boolean(this.upstreamSocket && this.upstreamSocket.readyState === WebSocket.OPEN),
        lastMessageAgeMs,
        browserClients: this.state.getWebSockets().filter(socket => socket.readyState === WebSocket.OPEN).length
      }, 200);
    }
    if (request.method === "POST" && internalUrl.pathname === "/internal/scanner/client-heartbeat") {
      return this.withScannerCoordinationLock(async () => {
        let payload;
        try { payload = await request.json(); }
        catch { return json({ ok: false, error: "INVALID_BROWSER_SCANNER_HEARTBEAT" }, 400); }
        const clientId = String(payload?.clientId || "");
        if (!/^[A-Za-z0-9_-]{16,80}$/.test(clientId)) {
          return json({ ok: false, error: "INVALID_BROWSER_SCANNER_CLIENT_ID" }, 400);
        }
        const now = Date.now();
        const serverScanLockUntil = Number(await this.state.storage.get("backgroundSignalScanLockUntil")) || 0;
        if (serverScanLockUntil > now) {
          return json({
            ok: true, scannerOwner: false,
            reason: "SERVER_SCAN_ACTIVE",
            serverScanLockUntil: new Date(serverScanLockUntil).toISOString()
          }, 200);
        }
        const currentLease = await this.state.storage.get("browserScannerLease");
        if (currentLease && Number(currentLease.expiresAt) > now &&
            currentLease.clientId !== clientId) {
          return json({
            ok: true, scannerOwner: false,
            leaseExpiresAt: new Date(Number(currentLease.expiresAt)).toISOString()
          }, 200);
        }
        const expiresAt = now + BACKGROUND_BROWSER_HEARTBEAT_TTL_MS;
        await this.state.storage.put("browserScannerLease", { clientId, expiresAt });
        await this.state.storage.put("dashboardHeartbeatAt", now);
        return json({
          ok: true, scannerOwner: true,
          leaseExpiresAt: new Date(expiresAt).toISOString()
        }, 200);
      });
    }
    if (request.method === "POST" && internalUrl.pathname === "/internal/scanner/claim") {
      return this.withScannerCoordinationLock(async () => {
        const now = Date.now();
        const lockUntil = Number(await this.state.storage.get("backgroundSignalScanLockUntil")) || 0;
        if (lockUntil > now) {
          return json({ ok: false, reason: "SCAN_ALREADY_RUNNING" }, 409);
        }
        const dashboardHeartbeatAt = Number(await this.state.storage.get("dashboardHeartbeatAt")) || 0;
        const dashboardHeartbeatAgeMs = now - dashboardHeartbeatAt;
        if (dashboardHeartbeatAgeMs >= 0 &&
            dashboardHeartbeatAgeMs <= BACKGROUND_BROWSER_HEARTBEAT_TTL_MS) {
          return json({ ok: false, reason: "BROWSER_ACTIVE", heartbeatAgeMs: dashboardHeartbeatAgeMs }, 409);
        }
        const nextLockUntil = now + BACKGROUND_SCAN_LOCK_MS;
        await this.state.storage.put("backgroundSignalScanLockUntil", nextLockUntil);
        await this.state.storage.put("latestBackgroundScanStatus", {
          status: "RUNNING", reason: null, attemptedAt: new Date(now).toISOString()
        });
        return json({ ok: true, claimed: true, lockUntil: nextLockUntil }, 200);
      });
    }
    if (request.method === "POST" && internalUrl.pathname === "/internal/scanner/save") {
      return this.withScannerCoordinationLock(async () => {
      const now = Date.now();
      // Do not discard a completed read-only scan just because the dashboard
      // became active while it was running. The UI hides snapshots while RUNNING
      // and displays this new snapshot only after completion.
      let payload;
      try {
        const raw = await request.text();
        if (raw.length > 100000) return json({ ok: false, error: "BACKGROUND_SCAN_TOO_LARGE" }, 413);
        payload = JSON.parse(raw);
      } catch {
        return json({ ok: false, error: "BACKGROUND_SCAN_INVALID_JSON" }, 400);
      }
      if (payload?.source === "BROWSER") {
        const clientId = String(payload.browserClientId || "");
        const lease = await this.state.storage.get("browserScannerLease");
        if (!/^[A-Za-z0-9_-]{16,80}$/.test(clientId) ||
            lease?.clientId !== clientId || Number(lease?.expiresAt) <= now) {
          return json({ ok: false, error: "BROWSER_SCANNER_LEASE_NOT_OWNED" }, 409);
        }
      }
      const safeSnapshot = sanitizeStoredBackgroundScan(payload);
      if (!safeSnapshot) return json({ ok: false, error: "BACKGROUND_SCAN_SCHEMA_INVALID" }, 400);
      await this.state.storage.put("latestBackgroundSignalScan", safeSnapshot);
      await this.state.storage.put("latestBackgroundScanStatus", {
        status: "COMPLETED", reason: null,
        attemptedAt: (await this.state.storage.get("latestBackgroundScanStatus"))?.attemptedAt || safeSnapshot.startedAt,
        updatedAt: safeSnapshot.generatedAt
      });
      return json({
        ok: true,
        generatedAt: safeSnapshot.generatedAt,
        signalCount: safeSnapshot.signalCount
      }, 200);
      });
    }
    if (request.method === "POST" && internalUrl.pathname === "/internal/scanner/status") {
      let payload;
      try { payload = await request.json(); } catch { return json({ ok: false, error: "INVALID_STATUS" }, 400); }
      const allowed = new Set(["RUNNING", "COMPLETED", "FAILED", "SKIPPED"]);
      const reasons = new Set(["BROWSER_ACTIVE", "LEGACY_BROWSER_SESSION", "SCAN_ALREADY_RUNNING", "SCAN_FAILED"]);
      if (!allowed.has(payload?.status) ||
          (payload.reason != null && !reasons.has(payload.reason))) {
        return json({ ok: false, error: "INVALID_STATUS" }, 400);
      }
      const current = await this.state.storage.get("latestBackgroundScanStatus") || {};
      const lockUntil = Number(await this.state.storage.get("backgroundSignalScanLockUntil")) || 0;
      // A later cron tick can encounter the lock while the original scan is
      // still running. Do not overwrite its RUNNING state with a misleading
      // SKIPPED status; the active scan will set COMPLETED/FAILED on finish.
      if (current.status === "RUNNING" &&
          payload.status === "SKIPPED" &&
          payload.reason === "SCAN_ALREADY_RUNNING" &&
          lockUntil > Date.now()) {
        return json({ ok: true, status: current, preservedRunning: true }, 200);
      }
      const status = {
        status: payload.status,
        reason: payload.reason || null,
        attemptedAt: current.attemptedAt || new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      await this.state.storage.put("latestBackgroundScanStatus", status);
      return json({ ok: true, status }, 200);
    }
    if (request.method === "GET" && internalUrl.pathname === "/internal/scanner/latest") {
      const [snapshot, scanStatus] = await Promise.all([
        this.state.storage.get("latestBackgroundSignalScan"),
        this.state.storage.get("latestBackgroundScanStatus")
      ]);
      return json({ ok: true, snapshot: snapshot || null, scanStatus: scanStatus || null }, 200);
    }
    if (request.method === "POST" && internalUrl.pathname === "/internal/scanner/release") {
      await this.state.storage.delete("backgroundSignalScanLockUntil");
      return json({ ok: true, released: true }, 200);
    }
    if (request.method !== "GET" ||
        request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }
    const url = new URL(request.url);
    if (request.headers.get("Origin") !== url.origin) {
      return new Response("Origin not allowed", { status: 403 });
    }
    await this.loadKeys();
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server);
    await this.state.storage.deleteAlarm();
    if (this.instrumentKeys.length) {
      const current = this.upstreamSocket;
      if (current && current.readyState === WebSocket.OPEN) {
        const recycleAt = this.upstreamConnectedAt
          ? this.upstreamConnectedAt + 14 * 60 * 1000
          : Date.now() + 14 * 60 * 1000;
        await this.state.storage.setAlarm(Math.max(Date.now() + 1000, recycleAt));
      } else {
        this.ensureUpstream().catch(() => {});
      }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(_socket, message) {
    await this.loadKeys();
    let source;
    try {
      if (typeof message === "string") source = message;
      else if (message instanceof ArrayBuffer) source = new TextDecoder().decode(message);
      else if (ArrayBuffer.isView(message)) source = new TextDecoder().decode(message);
      else return;
      if (source.length > 60000) return;
      const payload = JSON.parse(source);
      if (payload?.method !== "sub" || payload?.data?.mode !== "ltpc" ||
          !Array.isArray(payload?.data?.instrumentKeys)) return;
      const incoming = [...new Set(payload.data.instrumentKeys)];
      const allowedInstrumentKey = key => typeof key === "string" && (
        /^(NSE|BSE)_INDEX\|[A-Za-z0-9 _-]{2,80}$/.test(key) ||
        /^(NSE|BSE)_FO\|[A-Za-z0-9 _.-]{2,100}$/.test(key)
      );
      if (!incoming.length || incoming.length > MARKET_FEED_SUBSCRIPTION_BATCH_SIZE ||
          incoming.some(key => !allowedInstrumentKey(key))) return;
      const merged = [...new Set([...this.instrumentKeys, ...incoming])];
      if (merged.length > MARKET_FEED_MAX_LTPC_INSTRUMENTS) return;
      this.instrumentKeys = merged;
      this.feedLeaseUntil = Date.now() + MARKET_FEED_SESSION_LEASE_MS;
      await this.state.storage.put("instrumentKeys", merged);
      await this.state.storage.put("feedLeaseUntil", this.feedLeaseUntil);
      await this.ensureUpstream();
      this.sendSubscription(incoming);
    } catch {
      // Ignore malformed client messages; never pass arbitrary commands upstream.
    }
  }

  async scheduleFeedMaintenance() {
    if ((this.collectorEnabled || this.feedLeaseUntil > Date.now()) && this.instrumentKeys.length) {
      // Keep the server-side Upstox intake alive after a browser tab disconnects.
      // Recycle before Cloudflare's 15-minute outbound-WebSocket keepalive window.
      const recycleAt = this.upstreamConnectedAt
        ? this.upstreamConnectedAt + 14 * 60 * 1000
        : Date.now() + 10000;
      await this.state.storage.setAlarm(Math.max(Date.now() + 1000, recycleAt));
      return;
    }
    await this.state.storage.setAlarm(Date.now() + 60000);
  }

  async webSocketClose() {
    if (this.state.getWebSockets().length === 0) await this.scheduleFeedMaintenance();
  }

  async webSocketError() {
    if (this.state.getWebSockets().length === 0) await this.scheduleFeedMaintenance();
  }

  sendSubscription(keys) {
    const socket = this.upstreamSocket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const missing = [...new Set(keys)].filter(key => !this.subscribedKeys.has(key));
    if (!missing.length) return;
    try {
      for (let offset = 0; offset < missing.length; offset += MARKET_FEED_SUBSCRIPTION_BATCH_SIZE) {
        const batch = missing.slice(offset, offset + MARKET_FEED_SUBSCRIPTION_BATCH_SIZE);
        const payload = {
          guid: "ai-trade-darshan-relay-" + Date.now() + "-" + offset,
          method: "sub",
          data: { mode: "ltpc", instrumentKeys: batch }
        };
        socket.send(new TextEncoder().encode(JSON.stringify(payload)));
        for (const key of batch) this.subscribedKeys.add(key);
      }
    } catch {
      try { socket.close(1011, "Subscription forwarding failed"); } catch (_) {}
    }
  }

  async ensureUpstream() {
    if (this.connecting) return this.connecting;
    if (this.upstreamSocket &&
        (this.upstreamSocket.readyState === WebSocket.OPEN ||
         this.upstreamSocket.readyState === WebSocket.CONNECTING)) return;
    if (!this.instrumentKeys.length) return;
    if (this.state.getWebSockets().length === 0 && this.feedLeaseUntil <= Date.now() && !this.collectorEnabled) return;

    this.connecting = (async () => {
      if (!this.env.UPSTOX_ACCESS_TOKEN) throw new Error("UPSTOX_TOKEN_NOT_CONFIGURED");
      const response = await fetch(
        "https://api.upstox.com/v3/feed/market-data-feed/authorize",
        {
          method: "GET",
          headers: {
            "Accept": "application/json",
            "Authorization": "Bearer " + this.env.UPSTOX_ACCESS_TOKEN
          },
          signal: AbortSignal.timeout(12000)
        }
      );
      const body = await response.json().catch(() => ({}));
      const socketUrl = body?.data?.authorized_redirect_uri;
      if (!response.ok || typeof socketUrl !== "string" || !socketUrl.startsWith("wss://")) {
        throw new Error("UPSTOX_FEED_AUTHORIZATION_FAILED");
      }
      // Arm a short watchdog before creating the outbound socket. A socket
      // that remains CONNECTING without open/error/close must not pin the
      // Durable Object forever with no maintenance alarm.
      await this.state.storage.setAlarm(Date.now() + MARKET_FEED_CONNECT_TIMEOUT_MS);
      const upstream = new WebSocket(socketUrl);
      this.upstreamSocket = upstream;
      this.subscribedKeys.clear();

      upstream.addEventListener("open", async () => {
        if (this.upstreamSocket !== upstream) return;
        this.upstreamConnectedAt = Date.now();
        this.sendSubscription(this.instrumentKeys);
        // Recycle before the 15-minute outbound-connection keepalive window ends.
        await this.state.storage.setAlarm(this.upstreamConnectedAt + 14 * 60 * 1000);
      });
      upstream.addEventListener("message", async event => {
        if (this.upstreamSocket !== upstream) return;
        // Record only a throttled transport heartbeat. Do not persist or expose
        // raw/normalised market data through the assistant endpoint.
        const now = Date.now();
        this.lastMessageAt = now;
        if (now - this.lastPersistedMessageAt >= 30000) {
          this.lastPersistedMessageAt = now;
          try { await this.state.storage.put("lastFeedMessageAt", now); } catch (_) {}
        }
        const clients = this.state.getWebSockets();
        for (const client of clients) {
          try {
            if (client.readyState === WebSocket.OPEN) client.send(event.data);
          } catch {
            try { client.close(1011, "Feed forwarding failed"); } catch (_) {}
          }
        }
      });
      upstream.addEventListener("close", async () => {
        if (this.upstreamSocket !== upstream) return;
        this.upstreamSocket = null;
        this.subscribedKeys.clear();
        this.upstreamConnectedAt = 0;
        if (this.state.getWebSockets().length || this.feedLeaseUntil > Date.now() || this.collectorEnabled) {
          await this.state.storage.setAlarm(Date.now() + 10000);
        } else {
          await this.state.storage.setAlarm(Date.now() + 60000);
        }
      });
      upstream.addEventListener("error", () => {
        if (this.upstreamSocket === upstream) {
          try { upstream.close(1011, "Upstox upstream error"); } catch (_) {}
        }
      });
    })().catch(async error => {
      this.upstreamSocket = null;
      this.subscribedKeys.clear();
      if (this.state.getWebSockets().length || this.feedLeaseUntil > Date.now() || this.collectorEnabled) {
        // Keep retrying for an active server-side lease or background collector even with no browser clients.
        // The bounded delay avoids an Upstox authorization storm.
        await this.state.storage.setAlarm(Date.now() + 60000);
      }
      throw error;
    }).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async alarm() {
    await this.loadKeys();
    const hasClients = this.state.getWebSockets().length > 0;
    const leaseActive = this.feedLeaseUntil > Date.now();
    if (!hasClients && !leaseActive) {
      if (this.collectorEnabled) {
        if (!this.instrumentKeys.length) return;
        // The unattended collector has its own durable lifetime, independent
        // of the short browser-session lease.
        const old = this.upstreamSocket;
        this.upstreamSocket = null;
        this.subscribedKeys.clear();
        this.upstreamConnectedAt = 0;
        if (old) { try { old.close(1000, "Scheduled collector refresh"); } catch (_) {} }
        try { await this.ensureUpstream(); }
        catch { /* ensureUpstream schedules the bounded retry alarm */ }
        return;
      }
      const old = this.upstreamSocket;
      this.upstreamSocket = null;
      this.subscribedKeys.clear();
      this.upstreamConnectedAt = 0;
      if (old) { try { old.close(1000, "Feed session expired"); } catch (_) {} }
      await this.state.storage.delete("instrumentKeys");
      await this.state.storage.delete("feedLeaseUntil");
      this.instrumentKeys = [];
      this.feedLeaseUntil = 0;
      return;
    }
    if (!this.instrumentKeys.length) return;
    // Keep the stream active for the signed-in dashboard session even when its
    // browser socket is temporarily unavailable or the tab is backgrounded.
    // Proactive reconnect refreshes the one-time Upstox URL and subscription.
    const old = this.upstreamSocket;
    this.upstreamSocket = null;
    this.subscribedKeys.clear();
    if (old) { try { old.close(1000, "Scheduled feed refresh"); } catch (_) {} }
    try { await this.ensureUpstream(); }
    catch { /* ensureUpstream schedules a bounded retry alarm */ }
  }
}

async function getAssistantServiceHealth(env) {
  let collectorEnabled = false;
  let connected = false;
  let recentActivity = false;
  let backgroundScan = null;
  try {
    if (env.MARKET_FEED_RELAY) {
      const relay = env.MARKET_FEED_RELAY.get(
        env.MARKET_FEED_RELAY.idFromName("upstox-six-index-feed-v1")
      );
      const [collectorResponse, scanResponse] = await Promise.all([
        relay.fetch("https://market-feed-relay.internal/internal/collector/status"),
        relay.fetch("https://market-feed-relay.internal/internal/scanner/latest")
      ]);
      if (collectorResponse.ok) {
        const status = await collectorResponse.json();
        collectorEnabled = status?.enabled === true;
        connected = status?.connected === true;
        recentActivity = Number.isFinite(Number(status?.lastMessageAgeMs)) &&
          Number(status.lastMessageAgeMs) >= 0 && Number(status.lastMessageAgeMs) <= 120000;
      }
      if (scanResponse.ok) {
        const latest = await scanResponse.json();
        const snapshot = latest?.snapshot && typeof latest.snapshot === "object"
          ? latest.snapshot : null;
        const scanStatus = latest?.scanStatus && typeof latest.scanStatus === "object"
          ? latest.scanStatus : null;
        const indexNames = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"];
        const rows = Array.isArray(snapshot?.rows) ? snapshot.rows : [];
        const readinessRows = indexNames.map(index => {
          const row = rows.find(item => item?.index === index && Number(item.interval) === 5) || null;
          const technicalStatus = String(row?.status || "NOT_AVAILABLE");
          const reason = typeof row?.reason === "string" ? row.reason : null;
          const fiveMinuteStatus = ["BULLISH BIAS", "BEARISH BIAS", "SIDEWAYS / MIXED"].includes(technicalStatus)
            ? "READY"
            : /RATE LIMIT/i.test(technicalStatus + " " + (reason || "")) ? "RATE_LIMITED"
            : /STALE/i.test(technicalStatus + " " + (reason || "")) ? "STALE"
            : row ? "NOT_READY" : "NOT_AVAILABLE";
          const optionsStatusRaw = String(row?.optionStatus || "NOT_AVAILABLE");
          const futuresStatusRaw = String(row?.futuresStatus || "NOT_AVAILABLE");
          const breadthStatusRaw = String(row?.breadthStatus || "NOT_AVAILABLE");
          const futuresVwapReady =
            futuresStatusRaw === "FUTURES VWAP READY" ||
            /^(BULLISH|BEARISH) VWAP CONFIRM(?: • VOLUME BELOW AVERAGE)?$/i.test(futuresStatusRaw);
          const breadthStatus = row?.breadthSignalGrade === true
            ? "WEIGHTED_READY"
            : /UNWEIGHTED/i.test(breadthStatusRaw) ? "UNWEIGHTED_ONLY"
            : /RATE LIMIT/i.test(breadthStatusRaw) ? "RATE_LIMITED" : "NOT_READY";
          const optionsStatus = /TWO EXPIRY RESPONSES RECEIVED/i.test(optionsStatusRaw) ? "TWO_EXPIRIES_READY"
            : /RATE LIMIT/i.test(optionsStatusRaw) ? "RATE_LIMITED"
            : /SINGLE EXPIRY/i.test(optionsStatusRaw) ? "SINGLE_EXPIRY"
            : /NOT AVAILABLE/i.test(optionsStatusRaw) ? "NOT_AVAILABLE" : "NOT_READY";
          return {
            index,
            fiveMinuteStatus,
            fiveMinuteReason: reason,
            optionsStatus,
            futuresStatus: futuresVwapReady ? "READY"
              : /RATE LIMIT/i.test(futuresStatusRaw) ? "RATE_LIMITED"
              : /STALE/i.test(futuresStatusRaw) ? "STALE" : "NOT_READY",
            breadthStatus,
            weightedBreadthReady: row?.breadthSignalGrade === true,
            optionsReady: optionsStatus === "TWO_EXPIRIES_READY",
            futuresVwapReady
          };
        });
        const generatedAt = snapshot?.generatedAt || null;
        const generatedTime = Date.parse(generatedAt || "");
        backgroundScan = {
          status: scanStatus?.status || "UNKNOWN",
          generatedAt,
          attemptedAt: scanStatus?.attemptedAt || snapshot?.startedAt || null,
          ageSeconds: Number.isFinite(generatedTime)
            ? Math.max(0, Math.floor((Date.now() - generatedTime) / 1000)) : null,
          indexes: readinessRows
        };
      }
    }
  } catch {
    // The public assistant health surface fails closed to UNKNOWN.
  }
  return sanitizeAssistantHealth({
    serviceStatus: "RUNNING",
    backgroundCollector: collectorEnabled ? "RUNNING" : "WAITING",
    upstreamConnection: connected ? "CONNECTED" : "DISCONNECTED",
    feedActivity: recentActivity ? "RECENT" : "STALE_OR_NOT_RECEIVED",
    backgroundScan,
    signalEngine: "BROWSER_AND_BACKGROUND"
  });
}

async function startBackgroundFeedCollector(env) {
  if (!env.UPSTOX_ACCESS_TOKEN || !env.MARKET_FEED_RELAY) return;
  const instrumentKeys = await resolveBackgroundIndexKeys();
  const relay = env.MARKET_FEED_RELAY.get(
    env.MARKET_FEED_RELAY.idFromName("upstox-six-index-feed-v1")
  );
  const response = await relay.fetch("https://market-feed-relay.internal/internal/collector/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ instrumentKeys })
  });
  if (!response.ok) throw new Error("BACKGROUND_FEED_COLLECTOR_START_FAILED");
}

async function runScheduledBackgroundSignalScan(env, ctx) {
  if (backgroundScanRunning || !env.UPSTOX_ACCESS_TOKEN || !env.MARKET_FEED_RELAY ||
      !authConfigured(env) || typeof globalThis.MultiIndexScanner === "undefined") return;
  const relay = env.MARKET_FEED_RELAY.get(
    env.MARKET_FEED_RELAY.idFromName("upstox-six-index-feed-v1")
  );
  const claimResponse = await relay.fetch("https://market-feed-relay.internal/internal/scanner/claim", {
    method: "POST"
  });
  if (!claimResponse.ok) {
    const claim = await claimResponse.json().catch(() => ({}));
    const reason = ["BROWSER_ACTIVE", "LEGACY_BROWSER_SESSION", "SCAN_ALREADY_RUNNING"].includes(claim.reason)
      ? claim.reason : null;
    // The active browser scanner owns this interval and publishes its completed
    // snapshot. Preserve that status instead of recording a server-side skip.
    if (reason !== "BROWSER_ACTIVE") {
      await relay.fetch("https://market-feed-relay.internal/internal/scanner/status", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "SKIPPED", reason })
      }).catch(() => {});
    }
    return;
  }
  backgroundScanRunning = true;
  const previousFetch = globalThis.__AI_TRADE_SERVER_API_FETCH;
  try {
    const token = await createSessionToken(env.SESSION_SECRET);
    globalThis.__AI_TRADE_SERVER_API_FETCH = async (input, init = {}) => {
      const target = input instanceof Request ? input.url : String(input);
      const targetUrl = new URL(target);
      if (targetUrl.origin !== DEFAULT_ORIGIN) throw new Error("BACKGROUND_API_ORIGIN_NOT_ALLOWED");
      const requestHeaders = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
      requestHeaders.set("Cookie", AUTH_COOKIE + "=" + token);
      const internalRequest = new Request(targetUrl.toString(), { ...init, headers: requestHeaders });
      return handleWorkerRequest(internalRequest, env, ctx);
    };
    const snapshot = await runBackgroundSignalScan({
      scanner: globalThis.MultiIndexScanner,
      concurrency: 3
    });
    const saveResponse = await relay.fetch("https://market-feed-relay.internal/internal/scanner/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(snapshot)
    });
    if (!saveResponse.ok) {
      // If the owner reopens the dashboard while a background scan is running,
      // the Durable Object intentionally rejects that snapshot. This is a
      // browser-active skip, not a scanner failure.
      if (saveResponse.status === 409) {
        const rejected = await saveResponse.json().catch(() => ({}));
        if (rejected?.reason === "BROWSER_CONNECTED_DURING_SCAN") {
          await relay.fetch("https://market-feed-relay.internal/internal/scanner/status", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: "SKIPPED", reason: "BROWSER_ACTIVE" })
          }).catch(() => {});
          return;
        }
        throw new Error("BACKGROUND_SIGNAL_SNAPSHOT_SAVE_FAILED_409_" +
          String(rejected?.reason || rejected?.error || "UNKNOWN").slice(0, 100));
      }
      const failure = await saveResponse.text().catch(() => "");
      throw new Error("BACKGROUND_SIGNAL_SNAPSHOT_SAVE_FAILED_" + saveResponse.status + "_" + failure.slice(0, 100));
    }
  } catch (error) {
    console.error("Background signal scan failed:", String(error?.message || error).slice(0, 180));
    try {
      await relay.fetch("https://market-feed-relay.internal/internal/scanner/status", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "FAILED", reason: "SCAN_FAILED" })
      });
    } catch (_) {}
  } finally {
    if (previousFetch === undefined) delete globalThis.__AI_TRADE_SERVER_API_FETCH;
    else globalThis.__AI_TRADE_SERVER_API_FETCH = previousFetch;
    try {
      await relay.fetch("https://market-feed-relay.internal/internal/scanner/release", { method: "POST" });
    } catch (_) {}
    backgroundScanRunning = false;
  }
}

async function handleWorkerRequest(request, env, ctx) {
    const headers = corsHeaders(request, env);
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      const mcpHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Accept, MCP-Protocol-Version",
        "Cache-Control": "no-store",
        "Vary": "Origin"
      };
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: mcpHeaders });
      return handleAssistantMcpRequest(request, () => getAssistantServiceHealth(env));
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }


    // Private owner authentication. Login and operational-only assistant health
    // are public; dashboard assets and all market-data APIs require a signed session.
    if (url.pathname === "/api/auth/login") {
      if (request.method !== "POST") {
        return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405, headers);
      }
      if (!isSameOriginAuthRequest(request, url)) {
        return json({ ok: false, error: "ORIGIN_NOT_ALLOWED" }, 403, headers);
      }
      if (!authConfigured(env)) {
        return json({ ok: false, error: "AUTH_NOT_CONFIGURED" }, 503, headers);
      }

      let raw = "";
      let body;
      try {
        raw = await request.text();
        if (new TextEncoder().encode(raw).byteLength > 2048) {
          return json({ ok: false, error: "REQUEST_TOO_LARGE" }, 413, headers);
        }
        body = JSON.parse(raw);
      } catch {
        return json({ ok: false, error: "INVALID_LOGIN_REQUEST" }, 400, headers);
      }

      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const ipHash = base64UrlEncode(await sha256Bytes(ip));
      try {
        const limiter = env.LOGIN_RATE_LIMITER.get(
          env.LOGIN_RATE_LIMITER.idFromName("owner-login-attempts-v1")
        );
        const limitResponse = await limiter.fetch("https://login-rate-limiter/check", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ipHash })
        });
        const limit = await limitResponse.json().catch(() => ({}));
        if (limitResponse.status === 429 || limit.allowed !== true) {
          return json({
            ok: false, error: "LOGIN_RATE_LIMITED",
            retryAfter: Number(limit.retryAfter) || 900
          }, 429, {
            ...headers,
            "Retry-After": String(Number(limit.retryAfter) || 900)
          });
        }
        if (!limitResponse.ok) {
          return json({ ok: false, error: "LOGIN_LIMITER_UNAVAILABLE" }, 503, headers);
        }
      } catch {
        return json({ ok: false, error: "LOGIN_LIMITER_UNAVAILABLE" }, 503, headers);
      }

      const candidate = typeof body?.password === "string" ? body.password : "";
      const matched = await passwordMatches(candidate, env.APP_PASSWORD);
      if (!matched) {
        return json({ ok: false, error: "INVALID_CREDENTIALS" }, 401, headers);
      }

      const token = await createSessionToken(env.SESSION_SECRET);
      return json({
        ok: true,
        sessionExpiresIn: SESSION_TTL_MS / 1000,
        trading: "SIGNAL ONLY",
        ordersEnabled: false
      }, 200, {
        ...headers,
        "Set-Cookie": sessionCookie(token, SESSION_TTL_MS / 1000),
        "Cache-Control": "no-store",
        "Pragma": "no-cache"
      });
    }

    if (url.pathname === "/api/auth/logout") {
      if (request.method !== "POST") {
        return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405, headers);
      }
      if (!isSameOriginAuthRequest(request, url)) {
        return json({ ok: false, error: "ORIGIN_NOT_ALLOWED" }, 403, headers);
      }
      return json({ ok: true, signedOut: true }, 200, {
        ...headers,
        "Set-Cookie": sessionCookie("", 0),
        "Cache-Control": "no-store"
      });
    }

    // Public assistant endpoint is deliberately limited to operational status.
    // It never returns prices, candles, option-chain rows, signals or credentials.
    if (url.pathname === "/api/assistant/health") {
      if (request.method !== "GET") return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405, headers);
      const health = await getAssistantServiceHealth(env);
      return json(health, 200, { ...headers, "Cache-Control": "no-store" });
    }

    const authenticated = await hasValidSession(request, env);
    if (!authenticated) {
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return loginPageResponse();
      }
      if (url.pathname.startsWith("/api/") || url.pathname === "/health") {
        return json({
          ok: false, error: "AUTH_REQUIRED",
          message: "Sign in to access this private dashboard."
        }, 401, { ...headers, "Cache-Control": "no-store" });
      }
      return new Response(null, {
        status: 302,
        headers: { Location: "/", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/api/background-scan-heartbeat") {
      if (request.method !== "POST") {
        return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405, headers);
      }
      if (!env.MARKET_FEED_RELAY) {
        return json({ ok: false, error: "MARKET_FEED_RELAY_NOT_CONFIGURED" }, 503, headers);
      }
      const relay = env.MARKET_FEED_RELAY.get(
        env.MARKET_FEED_RELAY.idFromName("upstox-six-index-feed-v1")
      );
      let payload;
      try { payload = await request.json(); }
      catch { return json({ ok: false, error: "INVALID_BROWSER_SCANNER_HEARTBEAT" }, 400, headers); }
      const response = await relay.fetch("https://market-feed-relay.internal/internal/scanner/client-heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId: payload?.clientId })
      });
      const ownership = await response.json().catch(() => ({}));
      if (!response.ok) return json({ ok: false, error: "BACKGROUND_HEARTBEAT_FAILED" }, 503, headers);
      return json(ownership, 200, { ...headers, "Cache-Control": "no-store" });
    }

    if (url.pathname === "/api/browser-scan-save") {
      if (request.method !== "POST") {
        return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405, headers);
      }
      if (!env.MARKET_FEED_RELAY) {
        return json({ ok: false, error: "MARKET_FEED_RELAY_NOT_CONFIGURED" }, 503, headers);
      }
      let raw = "";
      let payload;
      try {
        raw = await request.text();
        if (new TextEncoder().encode(raw).byteLength > 100000) {
          return json({ ok: false, error: "BACKGROUND_SCAN_TOO_LARGE" }, 413, headers);
        }
        payload = JSON.parse(raw);
      } catch {
        return json({ ok: false, error: "BACKGROUND_SCAN_INVALID_JSON" }, 400, headers);
      }
      const safeSnapshot = sanitizeStoredBackgroundScan(payload);
      if (!safeSnapshot) {
        return json({ ok: false, error: "BACKGROUND_SCAN_SCHEMA_INVALID" }, 400, headers);
      }
      const relay = env.MARKET_FEED_RELAY.get(
        env.MARKET_FEED_RELAY.idFromName("upstox-six-index-feed-v1")
      );
      const browserClientId = String(payload.browserClientId || "");
      if (payload.source !== "BROWSER" || !/^[A-Za-z0-9_-]{16,80}$/.test(browserClientId)) {
        return json({ ok: false, error: "BROWSER_SCANNER_ID_REQUIRED" }, 400, headers);
      }
      const browserSnapshot = {
        ...safeSnapshot,
        source: "BROWSER",
        browserClientId
      };
      const saveResponse = await relay.fetch("https://market-feed-relay.internal/internal/scanner/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(browserSnapshot)
      });
      const saved = await saveResponse.json().catch(() => ({}));
      if (!saveResponse.ok) {
        return json({ ok: false, error: saved.error || "BROWSER_SCAN_SAVE_FAILED" }, saveResponse.status, headers);
      }
      return json({
        ok: true,
        source: "BROWSER",
        generatedAt: safeSnapshot.generatedAt,
        signalCount: safeSnapshot.signalCount
      }, 200, { ...headers, "Cache-Control": "no-store" });
    }

    if (url.pathname === "/api/background-signals") {
      if (request.method !== "GET") {
        return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405, headers);
      }
      if (!env.MARKET_FEED_RELAY) {
        return json({ ok: false, error: "MARKET_FEED_RELAY_NOT_CONFIGURED" }, 503, headers);
      }
      const relay = env.MARKET_FEED_RELAY.get(
        env.MARKET_FEED_RELAY.idFromName("upstox-six-index-feed-v1")
      );
      const response = await relay.fetch("https://market-feed-relay.internal/internal/scanner/latest");
      if (!response.ok) return json({ ok: false, error: "BACKGROUND_SCAN_STATUS_UNAVAILABLE" }, 503, headers);
      const stored = await response.json().catch(() => ({}));
      const snapshot = stored?.snapshot || null;
      const scanStatus = stored?.scanStatus && typeof stored.scanStatus === "object" ? {
        status: ["RUNNING", "COMPLETED", "FAILED", "SKIPPED"].includes(stored.scanStatus.status) ? stored.scanStatus.status : "UNKNOWN",
        reason: ["BROWSER_ACTIVE", "LEGACY_BROWSER_SESSION", "SCAN_ALREADY_RUNNING", "SCAN_FAILED"].includes(stored.scanStatus.reason) ? stored.scanStatus.reason : null,
        attemptedAt: typeof stored.scanStatus.attemptedAt === "string" ? stored.scanStatus.attemptedAt : null,
        updatedAt: typeof stored.scanStatus.updatedAt === "string" ? stored.scanStatus.updatedAt : null
      } : null;
      if (!snapshot) {
        return json({
           ok: true, fresh: false, generatedAt: null, scanStatus,
          signalCount: 0, signals: [], rows: [],
          message: "BACKGROUND_SCAN_NOT_COMPLETED"
        }, 200, { ...headers, "Cache-Control": "no-store" });
      }
      const generatedAt = Date.parse(snapshot.generatedAt || "");
      const ageMs = Date.now() - generatedAt;
      const fresh = Number.isFinite(generatedAt) && ageMs >= -30000 && ageMs <= 120000;
      const rows = Array.isArray(snapshot.rows) ? snapshot.rows.map(row => {
        if (!String(row.signalStatus || "").startsWith("BUY ")) return row;
        return fresh ? row : {
          ...row,
          signalStatus: "WAIT • BACKGROUND SIGNAL VALIDATION EXPIRED",
          selectedContract: "--",
          optionAnalysis: { action: "WAIT", reason: "BACKGROUND_SIGNAL_VALIDATION_EXPIRED" }
        };
      }) : [];
      return json({
        ok: true,
        fresh,
        generatedAt: snapshot.generatedAt,
        scanStatus,
        ageMs: Number.isFinite(ageMs) ? Math.max(0, ageMs) : null,
        signalTtlMs: 120000,
        signalCount: fresh && Array.isArray(snapshot.signals) ? snapshot.signals.length : 0,
        summary: fresh ? snapshot.summary : { buyCe: 0, buyPe: 0, waiting: rows.length, dataNotReady: rows.filter(row => row.status === "DATA NOT READY").length },
        signals: fresh && Array.isArray(snapshot.signals) ? snapshot.signals : [],
        rows,
        message: fresh ? "BACKGROUND_SCAN_FRESH" : "BACKGROUND_SIGNAL_VALIDATION_EXPIRED"
      }, 200, { ...headers, "Cache-Control": "no-store" });
    }

    // Authenticated browser-to-Worker WebSocket. The Durable Object owns the
    // Upstox connection so a backgrounded browser tab cannot stop market intake.
    if (url.pathname === "/api/market-feed/socket") {
      if (request.method !== "GET" ||
          request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ ok: false, error: "WEBSOCKET_UPGRADE_REQUIRED" }, 426, headers);
      }
      if (request.headers.get("Origin") !== url.origin) {
        return json({ ok: false, error: "ORIGIN_NOT_ALLOWED" }, 403, headers);
      }
      if (!env.MARKET_FEED_RELAY) {
        return json({ ok: false, error: "MARKET_FEED_RELAY_NOT_CONFIGURED" }, 503, headers);
      }
      const relay = env.MARKET_FEED_RELAY.get(
        env.MARKET_FEED_RELAY.idFromName("upstox-six-index-feed-v1")
      );
      return relay.fetch(request);
    }

    // Serve dashboard files from this Worker's bundled asset collection.
    // This block is reached only after the signed owner-session check above.
    if (!url.pathname.startsWith("/api/") &&
        url.pathname !== "/health" && url.pathname !== "/api/status") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405, headers);
      }
      if (!env.ASSETS || typeof env.ASSETS.fetch !== "function") {
        return json({ ok: false, error: "PRIVATE_ASSETS_NOT_CONFIGURED" }, 503, headers);
      }
      const asset = await env.ASSETS.fetch(request);
      const assetHeaders = new Headers(asset.headers);
      assetHeaders.set("Cache-Control", "private, no-store");
      assetHeaders.set("Pragma", "no-cache");
      assetHeaders.set("X-Content-Type-Options", "nosniff");
      return new Response(asset.body, {
        status: asset.status,
        statusText: asset.statusText,
        headers: assetHeaders
      });
    }
    if (request.method !== "GET") {
      return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405, headers);
    }

    if (url.pathname === "/" || url.pathname === "/health" || url.pathname === "/api/status") {
      const configured = Boolean(env.UPSTOX_ACCESS_TOKEN);
      return json({
        ok: true,
        app: "AI TRADE BY DARSHAN",
        status: "SERVER RUNNING",
        server: "CLOUD",
        provider: "UPSTOX",
        marketData: configured ? "TOKEN_CONFIGURED" : "NOT_CONFIGURED",
        trading: "SIGNAL ONLY",
        ordersEnabled: false
      }, 200, headers);
    }

    // Exchange status is sourced directly from Upstox. Unknown/error states fail closed.
    if (url.pathname === "/api/market-status") {
      if (!env.UPSTOX_ACCESS_TOKEN) return json({ ok: false, provider: "UPSTOX", error: "TOKEN_NOT_CONFIGURED" }, 503, headers);
      const exchange = String(url.searchParams.get("exchange") || "NSE").toUpperCase();
      if (!["NSE", "BSE"].includes(exchange)) return json({ ok: false, provider: "UPSTOX", error: "UNSUPPORTED_EXCHANGE" }, 400, headers);
      try {
        const upstream = await fetchUpstream("https://api.upstox.com/v2/market/status/" + exchange, {
          method: "GET", headers: { "Accept": "application/json", "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN }
        });
        const body = await upstream.json().catch(() => ({}));
        const status = String(body?.data?.status || "").toUpperCase();
        if (!upstream.ok || body?.status !== "success" || body?.data?.exchange !== exchange ||
            !["NORMAL_OPEN", "NORMAL_CLOSE", "PRE_OPEN_START", "PRE_OPEN_END", "CLOSING_START", "CLOSING_END"].includes(status)) {
          return json({ ok: false, provider: "UPSTOX", exchange, error: "UPSTOX_MARKET_STATUS_UNAVAILABLE", upstreamStatus: upstream.status }, upstream.ok ? 502 : upstream.status, headers);
        }
        return json({ ok: true, provider: "UPSTOX", exchange, marketStatus: status, open: status === "NORMAL_OPEN",
          upstreamUpdatedAt: Number(body?.data?.last_updated) || null, checkedAt: new Date().toISOString()
        }, 200, { ...headers, "Cache-Control": "no-store" });
      } catch {
        return json({ ok: false, provider: "UPSTOX", exchange, error: "UPSTREAM_UNAVAILABLE" }, 502, headers);
      }
    }

    // One-time Upstox V3 WebSocket authorization URL. The access token never reaches the browser.
    if (url.pathname === "/api/market-feed/authorize") {
      if (!env.UPSTOX_ACCESS_TOKEN) {
        return json({ ok: false, provider: "UPSTOX", error: "TOKEN_NOT_CONFIGURED" }, 503, headers);
      }
      try {
        const upstream = await fetchUpstream("https://api.upstox.com/v3/feed/market-data-feed/authorize", {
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
        const [nseRows, bseRows] = await Promise.all([
          loadExchangeInstrumentMaster("NSE"),
          loadExchangeInstrumentMaster("BSE")
        ]);
        const rows = [...nseRows, ...bseRows];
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
        MIDCPNIFTY: { exchange: "NSE", url: "https://www.niftyindices.com/IndexConstituent/ind_niftymidcapselect_list.csv", file: true },
        SENSEX: {
          exchange: "BSE",
          url: "https://www.bseindices.com/AsiaIndexAPI/api/Codewise_Indices/w?code=16",
          file: false, bseIndexCode: "16"
        },
        BANKEX: {
          exchange: "BSE",
          url: "https://www.bseindices.com/AsiaIndexAPI/api/Codewise_Indices/w?code=53",
          file: false, bseIndexCode: "53"
        }
      };
      const source = sources[indexId];
      if (!source) return json({ ok: false, error: "UNSUPPORTED_BREADTH_INDEX" }, 400, headers);
      try {
        const sourceResponse = await fetchUpstream(source.url, {
          headers: {
            "Accept": source.file ? "text/csv,text/plain,*/*" : "application/json",
            "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
            "Referer": source.exchange === "NSE" ? "https://www.niftyindices.com/" : "https://www.bseindices.com/"
          }
        });
        if (!sourceResponse.ok) throw new Error("OFFICIAL_CONSTITUENT_SOURCE_HTTP_" + sourceResponse.status);
        const body = await sourceResponse.text();
        let asOf;
        let members = [];
        if (source.file) {
          const lastModified = sourceResponse.headers.get("Last-Modified");
          if (!lastModified || !Number.isFinite(Date.parse(lastModified))) {
            throw new Error("OFFICIAL_CONSTITUENT_ASOF_NOT_PUBLISHED");
          }
          asOf = new Date(lastModified).toISOString();
          if (Date.now() - Date.parse(asOf) > 45 * 86400000 || Date.parse(asOf) > Date.now() + 86400000) {
            throw new Error("OFFICIAL_CONSTITUENT_FILE_STALE");
          }
          const rows = parseCsvRows(body);
          members = rows.map(row => ({
            symbol: String(row.symbol || row.tradingsymbol || "").trim().toUpperCase()
          })).filter(row => row.symbol);
        } else {
          const parsed = parseBseConstituents(body, source.bseIndexCode);
          if (!parsed.valid) throw new Error(parsed.reason || "BSE_CONSTITUENT_DATA_INVALID");
          asOf = parsed.asOf;
          if (Date.now() - Date.parse(asOf) > 100 * 86400000 || Date.parse(asOf) > Date.now() + 86400000) {
            throw new Error("BSE_OFFICIAL_CONSTITUENT_DATA_STALE");
          }
          members = parsed.rows.map(row => ({ symbol: row.scripCode, scripCode: row.scripCode }));
        }
        if (members.length < 5 || members.length > 100) throw new Error("OFFICIAL_CONSTITUENT_LIST_INVALID");
        const masterRows = await loadExchangeInstrumentMaster(source.exchange);
        let mapped = members.map(member => {
          const matches = masterRows.filter(row => {
            if (row.segment !== source.exchange + "_EQ" || typeof row.instrument_key !== "string") return false;
            if (source.exchange === "NSE") return String(row.trading_symbol || "").toUpperCase() === member.symbol;
            return String(row.exchange_token || "") === member.scripCode;
          });
          return matches.length === 1 ? {
            symbol: member.symbol,
            instrumentKey: matches[0].instrument_key,
            quoteSymbol: String(matches[0].trading_symbol || member.symbol).trim()
          } : null;
        });
        if (mapped.some(item => !item) || new Set(mapped.map(item => item.symbol)).size !== mapped.length) {
          throw new Error("CONSTITUENT_INSTRUMENT_MAPPING_INCOMPLETE_OR_AMBIGUOUS");
        }

        // Optional official component weights. Never estimate or hardcode weights.
        // The JSON is configured by the operator from an exchange-authorized export.
        let weightStatus = "WEIGHTS_NOT_CONFIGURED";
        let weightAsOfValue = null;
        let configuredWeightSource = null;
        if (env.OFFICIAL_INDEX_WEIGHTS_JSON) {
          let allWeights;
          try { allWeights = JSON.parse(env.OFFICIAL_INDEX_WEIGHTS_JSON); }
          catch { throw new Error("OFFICIAL_WEIGHT_CONFIGURATION_INVALID_JSON"); }
          const config = allWeights?.[indexId];
          if (config) {
            const expectedWeightSource = source.exchange === "NSE"
              ? "NSE_INDICES_MONTHLY_REPORT_WEIGHTAGE"
              : "BSE_OFFICIAL_INDEX_COMPONENT_WEIGHTS";
            if (config.source !== expectedWeightSource || !Array.isArray(config.constituents)) {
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
            weightAsOfValue = new Date(weightAsOf).toISOString();
            configuredWeightSource = expectedWeightSource;
          }
        }
        const keys = mapped.map(item => item.instrumentKey);
        const quoteUrl = new URL("https://api.upstox.com/v3/market-quote/quotes");
        quoteUrl.searchParams.set("instrument_key", keys.join(","));
        const quoteResponse = await fetchUpstream(quoteUrl.toString(), {
          headers: { "Accept": "application/json", "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN }
        });
        const quotePayload = await quoteResponse.json().catch(() => ({}));
        if (!quoteResponse.ok || quotePayload?.status !== "success") throw new Error("LIVE_CONSTITUENT_QUOTES_UNAVAILABLE");
        const quoteProblems = [];
        const quoteRows = mapped.map(member => {
          const quoteKey = source.exchange + "_EQ:" + member.quoteSymbol;
          const quoteValues = Object.values(quotePayload?.data || {});
          const quote = quotePayload?.data?.[quoteKey] ||
            quoteValues.find(item => item?.instrument_token === member.instrumentKey);
          const timestampValue = quote?.timestamp ?? quote?.last_trade_time ?? null;
          const numericTimestamp = typeof timestampValue === "number" ||
            (typeof timestampValue === "string" && /^\d{13}$/.test(timestampValue.trim()))
            ? Number(timestampValue) : NaN;
          const quoteTime = Number.isFinite(numericTimestamp)
            ? numericTimestamp : Date.parse(timestampValue || "");
          const lastPrice = Number(quote?.last_price);
          const previousClose = Number(quote?.prev_close_price);
          const reasons = [];
          if (!quote) reasons.push("QUOTE_MISSING");
          if (!Number.isFinite(quoteTime)) reasons.push("QUOTE_TIMESTAMP_INVALID");
          else if (Date.now() - quoteTime > 60000 || quoteTime - Date.now() > 30000) reasons.push("QUOTE_TIMESTAMP_STALE");
          if (!Number.isFinite(lastPrice) || lastPrice <= 0) reasons.push("LAST_PRICE_INVALID");
          if (!Number.isFinite(previousClose) || previousClose <= 0) reasons.push("PREVIOUS_CLOSE_INVALID");
          if (reasons.length) {
            quoteProblems.push({
              symbol: member.symbol, instrumentKey: member.instrumentKey,
              quoteKey, reasons,
              availableQuoteFields: quote ? Object.keys(quote).slice(0, 35) : []
            });
            return null;
          }
          return { ...member, lastPrice, previousClose, quoteTimestamp: new Date(quoteTime).toISOString() };
        });
        if (quoteRows.some(item => !item)) {
          throw new Error("LIVE_CONSTITUENT_QUOTE_STALE_OR_INCOMPLETE: " +
            JSON.stringify(quoteProblems.slice(0, 5)));
        }
        return json({
          ok: true, provider: "UPSTOX", index: indexId, exchange: source.exchange,
          source: source.exchange === "NSE" ? "NSE_OFFICIAL_CONSTITUENT_FILE" : "BSE_OFFICIAL_CONSTITUENT_API",
          mode: weightStatus === "OFFICIAL_WEIGHTED_COMPONENTS_READY" ? "WEIGHTED_CONSTITUENT" : "UNWEIGHTED_ADVANCE_DECLINE",
          weightSource: configuredWeightSource,
          weightAsOf: weightAsOfValue,
          asOf, receivedAt: new Date().toISOString(),
          constituents: mapped, quotes: quoteRows
        }, 200, headers);
      } catch (error) {
        const rateLimited = upstreamRateLimitUntil > Date.now();
        const retryAfterSeconds = rateLimited ? Math.max(1, rateLimitRetrySeconds()) : null;
        return json({
          ok: false, provider: "UPSTOX", index: indexId,
          error: rateLimited ? "UPSTOX_RATE_LIMITED" : "BREADTH_DATA_NOT_READY",
          details: String(error?.message || error).slice(0, 180),
          rateLimited,
          retryAfterSeconds
        }, rateLimited ? 429 : 503,
        rateLimited ? { ...headers, "Retry-After": String(retryAfterSeconds) } : headers);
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
        NIFTY: { exchange: "NSE", instrumentKey: "NSE_INDEX|Nifty 50", aliases: ["NIFTY 50", "NIFTY50"] },
        BANKNIFTY: { exchange: "NSE", instrumentKey: "NSE_INDEX|Nifty Bank", aliases: ["NIFTY BANK", "BANKNIFTY"] },
        FINNIFTY: { exchange: "NSE", instrumentKey: "NSE_INDEX|Nifty Fin Service", aliases: ["NIFTY FIN SERVICE", "NIFTY FINANCIAL SERVICES", "FINNIFTY"] },
        MIDCPNIFTY: { exchange: "NSE", instrumentKey: "NSE_INDEX|NIFTY MID SELECT", aliases: ["NIFTY MID SELECT", "NIFTY MIDCAP SELECT", "MIDCPNIFTY"] },
        SENSEX: { exchange: "BSE", instrumentKey: "BSE_INDEX|SENSEX", aliases: ["SENSEX", "BSE SENSEX"] },
        BANKEX: { exchange: "BSE", instrumentKey: "BSE_INDEX|BANKEX", aliases: ["BANKEX", "BSE BANKEX"] }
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
        const masterPayload = await loadExchangeInstrumentMaster(target.exchange);
        const aliases = new Set(target.aliases.map(value => value.toUpperCase().replace(/[^A-Z0-9]/g, "")));
        // Prefer Upstox's canonical instrument_key when it is present in
        // the official exchange master. Aliases are only a fallback; never
        // fabricate an instrument key.
        const exactMatch = masterPayload.find(row =>
          String(row?.segment || "").toUpperCase() === target.exchange + "_INDEX" &&
          row?.instrument_key === target.instrumentKey
        );
        const matches = exactMatch ? [exactMatch] : masterPayload.filter(row => {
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
        const lookbackDays = Number(interval) <= 15 ? 30 : 89;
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
          fetchHistoricalCandleCached(historicalUrl, { headers: authHeaders }),
          fetchIntradayCandleCached(
            intradayUrl,
            { headers: authHeaders },
            15000,
            intradayCandleCacheTtlSeconds(Number(interval))
          )
        ]);
        const [historicalData, intradayData] = await Promise.all([
          historicalResponse.json().catch(() => ({})),
          intradayResponse.json().catch(() => ({}))
        ]);
        if (!historicalResponse.ok || !intradayResponse.ok ||
            historicalData?.status !== "success" || intradayData?.status !== "success") {
          const summarizeUpstreamError = body => {
            const first = Array.isArray(body?.errors) ? body.errors[0] : null;
            const message = first?.message || first?.error || body?.message ||
              body?.error || body?.status || "UNKNOWN_UPSTREAM_ERROR";
            return String(message).replace(/\s+/g, " ").trim().slice(0, 120);
          };
          const historicalError = summarizeUpstreamError(historicalData);
          const intradayError = summarizeUpstreamError(intradayData);
          const rateLimited = historicalResponse.status === 429 || intradayResponse.status === 429;
          const retryAfterSeconds = rateLimited ? Math.max(1, rateLimitRetrySeconds()) : null;
          return json({
            ok: false, provider: "UPSTOX", index: indexId, instrumentKey,
            error: "INDEX_CANDLE_UPSTREAM_FAILED",
            rateLimited,
            retryAfterSeconds,
            historicalStatus: historicalResponse.status,
            intradayStatus: intradayResponse.status,
            historicalError,
            intradayError,
            details: "Historical: " + historicalError + " • Intraday: " + intradayError
          }, rateLimited ? 429 : 502,
          rateLimited ? { ...headers, "Retry-After": String(retryAfterSeconds) } : headers);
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
        const rateLimited = upstreamRateLimitUntil > Date.now();
        const retryAfterSeconds = rateLimited ? Math.max(1, rateLimitRetrySeconds()) : null;
        return json({
          ok: false, provider: "UPSTOX", index: indexId,
          error: rateLimited ? "UPSTOX_RATE_LIMITED" : "INDEX_CANDLE_DATA_UNAVAILABLE",
          details: String(error?.message || error).slice(0, 160),
          rateLimited,
          retryAfterSeconds
        }, rateLimited ? 429 : 502,
        rateLimited ? { ...headers, "Retry-After": String(retryAfterSeconds) } : headers);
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
        const cacheKey = new Request("https://ai-trade-by-darshan.internal/resolved-index-futures-v3-" + indexId);
        let resolved = null;
        if (cache) {
          const cached = await cache.match(cacheKey);
          if (cached) resolved = await cached.json();
        }
        const now = Date.now();
        let indexKey = resolved?.indexKey || null;
        let futureCandidates = Array.isArray(resolved?.futureCandidates)
          ? resolved.futureCandidates.filter(item =>
            typeof item?.instrument_key === "string" &&
            Number.isFinite(Number(item.expiry)) && Number(item.expiry) >= now
          )
          : (resolved?.future && Number(resolved.future.expiry) >= now ? [resolved.future] : []);
        if (!indexKey || !futureCandidates.length) {
          const rows = await loadExchangeInstrumentMaster(target.exchange);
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
          const byInstrument = new Map();
          for (const row of rows) {
            if (String(row?.segment || "").toUpperCase() !== target.exchange + "_FO" ||
                String(row?.instrument_type || "").toUpperCase() !== "FUT" ||
                (row?.underlying_type != null && String(row.underlying_type).toUpperCase() !== "INDEX") ||
                row?.underlying_key !== indexKey || typeof row?.instrument_key !== "string") continue;
            const expiry = Number(row?.expiry);
            if (!Number.isFinite(expiry) || expiry < now) continue;
            if (!byInstrument.has(row.instrument_key)) {
              byInstrument.set(row.instrument_key, {
                instrument_key: row.instrument_key,
                trading_symbol: row.trading_symbol || null,
                expiry
              });
            }
          }
          const eligibleFutureCount = byInstrument.size;
          futureCandidates = [...byInstrument.values()]
            .sort((a, b) => Number(a.expiry) - Number(b.expiry))
            .slice(0, 4);
          if (!futureCandidates.length) return json({
            ok: false, provider: "UPSTOX", index: indexId,
            error: "INDEX_FUTURE_NOT_AVAILABLE", eligibleFutureCount
          }, 422, headers);
          if (cache) {
            await cache.put(cacheKey, new Response(JSON.stringify({ indexKey, futureCandidates }), {
              headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=1800" }
            }));
          }
        }

        const today = istDateString(new Date());
        const lookbackDays = Number(interval) <= 5 ? 7 : Number(interval) <= 15 ? 14 : 89;
        const fromDate = subtractCalendarDays(today, lookbackDays);
        const authHeaders = { "Accept": "application/json", "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN };
        const intervalMs = Number(interval) * 60000;
        const sessionStart = Date.parse(today + "T09:15:00+05:30");
        // Try up to three nearby contracts when the nearest has no usable
        // current-session candles. BANKEX keeps its four-contract diagnostic
        // sweep because its BSE futures feed has previously returned stale rows.
        const candidateLimit = Math.min(indexId === "BANKEX" ? 4 : 3, futureCandidates.length);
        const candidateAttempts = [];
        let selectedCandidate = null;
        let bestCandidate = null;

        for (const futureCandidate of futureCandidates.slice(0, candidateLimit)) {
          const encodedKey = encodeURIComponent(futureCandidate.instrument_key);
          const historicalUrl = "https://api.upstox.com/v3/historical-candle/" + encodedKey +
            "/minutes/" + interval + "/" + today + "/" + fromDate;
          const intradayUrl = "https://api.upstox.com/v3/historical-candle/intraday/" + encodedKey +
            "/minutes/" + interval;
          const [historicalResponse, intradayResponse] = await Promise.all([
            fetchHistoricalCandleCached(historicalUrl, { headers: authHeaders }),
            fetchUpstream(intradayUrl, { headers: authHeaders })
          ]);
          const [historicalData, intradayData] = await Promise.all([
            historicalResponse.json().catch(() => ({})),
            intradayResponse.json().catch(() => ({}))
          ]);
          const candidateFetchedAt = Date.now();
          if (!historicalResponse.ok || !intradayResponse.ok ||
              historicalData?.status !== "success" || intradayData?.status !== "success") {
            const rateLimited = historicalResponse.status === 429 || intradayResponse.status === 429;
            candidateAttempts.push({
              symbol: futureCandidate.trading_symbol || futureCandidate.instrument_key,
              expiry: futureCandidate.expiry,
              error: "HIST " + historicalResponse.status + " / INTRA " + intradayResponse.status
            });
            if (rateLimited) {
              const retryAfterSeconds = Math.max(1, rateLimitRetrySeconds());
              return json({
                ok: false, provider: "UPSTOX", index: indexId,
                error: "INDEX_FUTURES_UPSTREAM_FAILED", rateLimited, retryAfterSeconds,
                historicalStatus: historicalResponse.status, intradayStatus: intradayResponse.status
              }, 429, { ...headers, "Retry-After": String(retryAfterSeconds) });
            }
            // A non-rate-limit failure may be isolated to this contract/expiry.
            // Try the next listed future for every index; HTTP 429 still stops
            // immediately above to protect the shared Upstox quota.
            continue;
          }

          const historicalCandles = Array.isArray(historicalData?.data?.candles) ? historicalData.data.candles : [];
          const intradayCandles = Array.isArray(intradayData?.data?.candles) ? intradayData.data.candles : [];
          const candleMap = new Map();
          for (const candle of [...historicalCandles, ...intradayCandles]) {
            if (Array.isArray(candle) && candle.length >= 6 && candle[0]) candleMap.set(String(candle[0]), candle);
          }
          const candles = Array.from(candleMap.values()).sort((a, b) => Date.parse(a[0]) - Date.parse(b[0]));
          const sessionEndMinute = istDateString(new Date(Number(futureCandidate.expiry))) === today ? 930 : 945;
          const sessionEndTime = String(Math.floor(sessionEndMinute / 60)).padStart(2, "0") + ":" +
            String(sessionEndMinute % 60).padStart(2, "0");
          const sessionEnd = Date.parse(today + "T" + sessionEndTime + ":00+05:30");
          const completedTodayCandles = candles.filter(candle => {
            const time = Date.parse(candle[0]);
            return Number.isFinite(time) && time >= sessionStart && time < sessionEnd &&
              time + intervalMs <= sessionEnd && time + intervalMs <= candidateFetchedAt;
          });
          const positiveVolumeTodayCount = completedTodayCandles.filter(candle =>
            Number(candle[5]) > 0
          ).length;
          const zeroVolumeTodayCount = completedTodayCandles.length - positiveVolumeTodayCount;
          const todayVolumeTotal = completedTodayCandles.reduce((sum, candle) =>
            sum + Math.max(0, Number(candle[5]) || 0), 0);
          const latestCompletedTodayTime = completedTodayCandles.length
            ? Math.max(...completedTodayCandles.map(candle => Date.parse(candle[0])))
            : null;
          const latestCompletedTodayAt = Number.isFinite(latestCompletedTodayTime)
            ? new Date(latestCompletedTodayTime).toISOString() : null;
          const minutesIntoSession = Math.max(0, Math.min(sessionEnd - sessionStart, candidateFetchedAt - sessionStart));
          const maximumSessionBars = Math.floor((sessionEnd - sessionStart) / intervalMs);
          const expectedBars = Math.min(maximumSessionBars,
            Math.max(0, Math.floor((minutesIntoSession - intervalMs) / intervalMs) + 1));
          const minimumPositiveBars = Math.max(3, Math.ceil(expectedBars * 0.5));
          const latestIsFresh = Number.isFinite(latestCompletedTodayTime) &&
            candidateFetchedAt - (latestCompletedTodayTime + intervalMs) <= 10 * 60000 &&
            latestCompletedTodayTime + intervalMs <= candidateFetchedAt;
          const readyForCurrentSession = positiveVolumeTodayCount >= minimumPositiveBars && latestIsFresh;
          const latestCandleAt = sourceRows => {
            const times = sourceRows.map(candle => Date.parse(candle?.[0])).filter(Number.isFinite);
            return times.length ? new Date(Math.max(...times)).toISOString() : null;
          };
          const attempt = {
            future: futureCandidate,
            fetchedAt: candidateFetchedAt,
            historicalCandles,
            intradayCandles,
            candles,
            sessionEndMinute,
            sessionEnd,
            completedTodayCandles,
            candleDiagnostics: {
              historicalCount: historicalCandles.length,
              intradayCount: intradayCandles.length,
              mergedCount: candles.length,
              completedTodayCount: completedTodayCandles.length,
              positiveVolumeTodayCount,
              zeroVolumeTodayCount,
              todayVolumeTotal,
              latestCompletedTodayAt,
              latestHistoricalAt: latestCandleAt(historicalCandles),
              latestIntradayAt: latestCandleAt(intradayCandles),
              latestMergedAt: latestCandleAt(candles)
            },
            positiveVolumeTodayCount,
            latestCompletedTodayTime,
            readyForCurrentSession
          };
          candidateAttempts.push({
            symbol: futureCandidate.trading_symbol || futureCandidate.instrument_key,
            expiry: futureCandidate.expiry,
            completed: completedTodayCandles.length,
            positive: positiveVolumeTodayCount,
            minimumPositive: minimumPositiveBars,
            latest: latestCompletedTodayAt,
            ready: readyForCurrentSession
          });
          if (!bestCandidate ||
              attempt.positiveVolumeTodayCount > bestCandidate.positiveVolumeTodayCount ||
              (attempt.positiveVolumeTodayCount === bestCandidate.positiveVolumeTodayCount &&
               Number(attempt.latestCompletedTodayTime || 0) > Number(bestCandidate.latestCompletedTodayTime || 0))) {
            bestCandidate = attempt;
          }
          // If the nearest contract is missing/stale or has too few current-session
          // bars, try the next listed future. This is a data-source fallback only;
          // scanner VWAP/relative-volume and direction checks remain mandatory.
          if (readyForCurrentSession) {
            selectedCandidate = attempt;
            break;
          }
        }

        selectedCandidate = selectedCandidate || bestCandidate;
        if (!selectedCandidate) {
          return json({
            ok: false, provider: "UPSTOX", index: indexId,
            error: "INDEX_FUTURES_DATA_UNAVAILABLE",
            candidateAttempts
          }, 502, headers);
        }
        const future = selectedCandidate.future;
        const fetchedAt = selectedCandidate.fetchedAt;
        const historicalCandles = selectedCandidate.historicalCandles;
        const intradayCandles = selectedCandidate.intradayCandles;
        const candles = selectedCandidate.candles;
        const sessionEndMinute = selectedCandidate.sessionEndMinute;
        const sessionEnd = selectedCandidate.sessionEnd;
        const completedTodayCandles = selectedCandidate.completedTodayCandles;
        const completedTodayCount = selectedCandidate.candleDiagnostics.completedTodayCount;
        const positiveVolumeTodayCount = selectedCandidate.candleDiagnostics.positiveVolumeTodayCount;
        const zeroVolumeTodayCount = selectedCandidate.candleDiagnostics.zeroVolumeTodayCount;
        const todayVolumeTotal = selectedCandidate.candleDiagnostics.todayVolumeTotal;
        const latestCompletedTodayAt = selectedCandidate.candleDiagnostics.latestCompletedTodayAt;
        const latestCandleAt = sourceRows => {
          const times = sourceRows.map(candle => Date.parse(candle?.[0])).filter(Number.isFinite);
          return times.length ? new Date(Math.max(...times)).toISOString() : null;
        };
        const candleDiagnostics = {
          ...selectedCandidate.candleDiagnostics,
          ...(Number(interval) === 5 && (indexId === "BANKEX" || candidateAttempts.length > 1)
            ? { candidateAttempts } : {})
        };
        // Opt-in raw feed diagnostics for BANKEX 5-minute candles. Keep the
        // normal six-index response lean; this exposes source-level timestamps
        // and volumes only when the scanner explicitly requests diagnostics.
        let sessionDiagnostics = null;
        if (indexId === "BANKEX" && Number(interval) === 5 &&
            url.searchParams.get("diagnostics") === "1") {
          const isCompletedSessionCandle = candle => {
            const time = Date.parse(candle?.[0]);
            return Number.isFinite(time) && time >= sessionStart && time < sessionEnd &&
              time + intervalMs <= sessionEnd && time + intervalMs <= fetchedAt;
          };
          const toSessionRows = rows => rows.filter(isCompletedSessionCandle)
            .map(candle => ({
              timestamp: String(candle[0]),
              volume: Number(candle[5])
            }))
            .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

          const historicalSession = toSessionRows(historicalCandles);
          const intradaySession = toSessionRows(intradayCandles);
          const sourceByTimestamp = new Map(
            historicalSession.map(row => [row.timestamp, "HISTORICAL"])
          );
          for (const row of intradaySession) sourceByTimestamp.set(row.timestamp, "INTRADAY");

          const mergedSession = toSessionRows(candles).map(row => ({
            ...row,
            source: sourceByTimestamp.get(row.timestamp) || "UNKNOWN"
          }));
          const expectedTimestamps = [];
          for (let time = sessionStart;
               time + intervalMs <= sessionEnd && time + intervalMs <= fetchedAt;
               time += intervalMs) {
            expectedTimestamps.push(new Date(time).toISOString());
          }
          const mergedTimes = new Set(mergedSession.map(row => Date.parse(row.timestamp)));
          const missingTimestamps = expectedTimestamps.filter(timestamp =>
            !mergedTimes.has(Date.parse(timestamp))
          );
          const zeroVolumeTimestamps = mergedSession
            .filter(row => row.volume === 0)
            .map(row => row.timestamp);
          const candleVolumeTotal = mergedSession.reduce((sum, row) => sum + row.volume, 0);

          // Compare candle aggregation with the exchange snapshot for the exact
          // resolved BANKEX future. This is diagnostic only and never feeds
          // signal gating, execution, or paper-position calculations.
          let marketQuote = { status: "QUOTE_NOT_READY" };
          try {
            const quoteUrl = "https://api.upstox.com/v3/market-quote/quotes?instrument_key=" +
              encodeURIComponent(future.instrument_key);
            const quoteResponse = await fetchUpstream(quoteUrl, { headers: authHeaders });
            const quoteBody = await quoteResponse.json().catch(() => ({}));
            if (quoteResponse.ok && quoteBody?.status === "success") {
              const quote = findQuoteForInstrumentKey(quoteBody.data, future.instrument_key);
              if (quote) {
                const dailyVolume = Number(quote.volume);
                const rawLastTradeTime = quote.last_trade_time;
                const numericLastTradeTime = Number(rawLastTradeTime);
                const parsedLastTradeTime = Number.isFinite(numericLastTradeTime) && numericLastTradeTime > 0
                  ? numericLastTradeTime
                  : Date.parse(String(rawLastTradeTime || ""));
                const bestBid = Array.isArray(quote.depth?.buy) ? quote.depth.buy[0] : null;
                const bestAsk = Array.isArray(quote.depth?.sell) ? quote.depth.sell[0] : null;
                const quoteIsCurrentSession = Number.isFinite(parsedLastTradeTime) &&
                  parsedLastTradeTime >= sessionStart && parsedLastTradeTime <= fetchedAt + 30000 &&
                  parsedLastTradeTime < sessionEnd;
                marketQuote = {
                  status: quoteIsCurrentSession ? "READY" : "STALE",
                  dailyVolume: Number.isFinite(dailyVolume) ? dailyVolume : null,
                  candleVolumeTotal,
                  volumeDifference: Number.isFinite(dailyVolume) ? dailyVolume - candleVolumeTotal : null,
                  lastPrice: Number.isFinite(Number(quote.last_price)) ? Number(quote.last_price) : null,
                  lastTradeAt: Number.isFinite(parsedLastTradeTime)
                    ? new Date(parsedLastTradeTime).toISOString() : null,
                  openInterest: Number.isFinite(Number(quote.oi)) ? Number(quote.oi) : null,
                  totalBuyQuantity: Number.isFinite(Number(quote.total_buy_quantity))
                    ? Number(quote.total_buy_quantity) : null,
                  totalSellQuantity: Number.isFinite(Number(quote.total_sell_quantity))
                    ? Number(quote.total_sell_quantity) : null,
                  bestBidPrice: Number.isFinite(Number(bestBid?.price)) ? Number(bestBid.price) : null,
                  bestBidQuantity: Number.isFinite(Number(bestBid?.quantity)) ? Number(bestBid.quantity) : null,
                  bestAskPrice: Number.isFinite(Number(bestAsk?.price)) ? Number(bestAsk.price) : null,
                  bestAskQuantity: Number.isFinite(Number(bestAsk?.quantity)) ? Number(bestAsk.quantity) : null
                };
              } else {
                marketQuote = { status: "QUOTE_INSTRUMENT_NOT_FOUND", candleVolumeTotal };
              }
            } else {
              marketQuote = {
                status: quoteResponse.status === 429 ? "QUOTE_RATE_LIMITED" : "QUOTE_API_UNAVAILABLE",
                httpStatus: quoteResponse.status,
                candleVolumeTotal
              };
            }
          } catch (error) {
            marketQuote = {
              status: "QUOTE_REQUEST_FAILED",
              detail: String(error?.message || error).slice(0, 100),
              candleVolumeTotal
            };
          }

          sessionDiagnostics = {
            interval: 5,
            expectedCount: expectedTimestamps.length,
            historicalSession,
            intradaySession,
            mergedSession,
            missingTimestamps,
            zeroVolumeTimestamps,
            marketQuote
          };
        }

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
          interval: Number(interval), sessionEndMinute, receivedAt: new Date(fetchedAt).toISOString(),
          candleDiagnostics,
          ...(sessionDiagnostics ? { sessionDiagnostics } : {}),
          data: { status: "success", data: { candles } } }, 200, headers);
      } catch (error) {
        const rateLimited = upstreamRateLimitUntil > Date.now();
        const retryAfterSeconds = rateLimited ? Math.max(1, rateLimitRetrySeconds()) : null;
        return json({
          ok: false, provider: "UPSTOX", index: indexId,
          error: rateLimited ? "UPSTOX_RATE_LIMITED" : "INDEX_FUTURES_DATA_UNAVAILABLE",
          details: String(error?.message || error).slice(0, 160),
          rateLimited,
          retryAfterSeconds
        }, rateLimited ? 429 : 502,
        rateLimited ? { ...headers, "Retry-After": String(retryAfterSeconds) } : headers);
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
          !/^(nearest_expiry|next_expiry|third_expiry|current_week|next_week|far_week|current_month|next_month|far_month|\d{4}-\d{2}-\d{2})$/.test(expiry)) {
        return json({ ok: false, error: "INVALID_INDEX_OPTION_CHAIN_PARAMETERS" }, 400, headers);
      }
      try {
        const target = definitions[indexId];
        const rows = await loadExchangeInstrumentMaster(target.exchange);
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
          const selectors = resolveIndexOptionExpirySelectors(indexId, availableExpiries);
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
        const upstream = await fetchUpstream(upstreamUrl.toString(), {
          headers: { "Accept": "application/json", "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN }
        });
        const body = await upstream.json().catch(() => ({}));
        const upstreamChainStatus = String(body?.status || "").toLowerCase();
        const chainStatusAccepted = ["success", "partial_success"].includes(upstreamChainStatus);
        if (!upstream.ok || !chainStatusAccepted || !Array.isArray(body?.data) || body.data.length < 5) {
          const rateLimited = upstream.status === 429;
          const retryAfterSeconds = rateLimited ? Math.max(1, rateLimitRetrySeconds()) : null;
          return json({
            ok: false, provider: "UPSTOX", index: indexId,
            error: rateLimited ? "UPSTOX_RATE_LIMITED" :
              upstreamChainStatus === "partial_success" ? "OPTION_CHAIN_PARTIAL_DATA_INSUFFICIENT" :
              "OPTION_CHAIN_NOT_AVAILABLE_FOR_INDEX",
            upstreamStatus: upstream.status,
            upstreamChainStatus: upstreamChainStatus || null,
            receivedStrikes: Array.isArray(body?.data) ? body.data.length : 0,
            rateLimited,
            retryAfterSeconds,
            details: body
          }, upstream.ok ? 422 : upstream.status,
          rateLimited ? { ...headers, "Retry-After": String(retryAfterSeconds) } : headers);
        }
        const partialChain = upstreamChainStatus === "partial_success";
        const mismatchedUnderlyingRows = body.data.filter(row =>
          row?.underlying_key && row.underlying_key !== indexKey
        ).length;
        if (mismatchedUnderlyingRows > 0) {
          return json({
            ok: false, provider: "UPSTOX", index: indexId,
            error: "OPTION_CHAIN_UNDERLYING_MISMATCH",
            mismatchedUnderlyingRows
          }, 502, headers);
        }
        const optionLotSizes = new Map(rows
          .filter(item => item?.segment === target.exchange + "_FO" &&
            item?.underlying_key === indexKey && ["CE", "PE"].includes(String(item?.instrument_type || "").toUpperCase()) &&
            Number.isInteger(Number(item?.lot_size)) && Number(item.lot_size) > 0)
          .map(item => [item.instrument_key, Number(item.lot_size)]));
        const data = body.data.map(row => ({
          expiry: row.expiry,
          strikePrice: Number(row.strike_price),
          underlyingSpotPrice: Number(row.underlying_spot_price),
          pcr: Number(row.pcr),
          call: {
            instrumentKey: row.call_options?.instrument_key || null,
            lotSize: optionLotSizes.get(row.call_options?.instrument_key) || null,
            ltp: Number(row.call_options?.market_data?.ltp) || 0,
            volume: Number(row.call_options?.market_data?.volume) || 0,
            oi: Number(row.call_options?.market_data?.oi) || 0,
            previousOi: Number(row.call_options?.market_data?.prev_oi) || 0,
            closePrice: Number(row.call_options?.market_data?.close_price) || 0,
            delta: Number(row.call_options?.option_greeks?.delta),
            theta: Number(row.call_options?.option_greeks?.theta),
            gamma: Number(row.call_options?.option_greeks?.gamma),
            vega: Number(row.call_options?.option_greeks?.vega),
            pop: Number(row.call_options?.option_greeks?.pop),
            iv: Number(row.call_options?.option_greeks?.iv),
            bidPrice: Number(row.call_options?.market_data?.bid_price) || 0,
            bidQty: Number(row.call_options?.market_data?.bid_qty) || 0,
            askPrice: Number(row.call_options?.market_data?.ask_price) || 0,
            askQty: Number(row.call_options?.market_data?.ask_qty) || 0
          },
          put: {
            instrumentKey: row.put_options?.instrument_key || null,
            lotSize: optionLotSizes.get(row.put_options?.instrument_key) || null,
            ltp: Number(row.put_options?.market_data?.ltp) || 0,
            volume: Number(row.put_options?.market_data?.volume) || 0,
            oi: Number(row.put_options?.market_data?.oi) || 0,
            previousOi: Number(row.put_options?.market_data?.prev_oi) || 0,
            closePrice: Number(row.put_options?.market_data?.close_price) || 0,
            delta: Number(row.put_options?.option_greeks?.delta),
            theta: Number(row.put_options?.option_greeks?.theta),
            gamma: Number(row.put_options?.option_greeks?.gamma),
            vega: Number(row.put_options?.option_greeks?.vega),
            pop: Number(row.put_options?.option_greeks?.pop),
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
          partial: partialChain,
          upstreamChainStatus,
          availableExpiries: availableExpiries.slice(0, 24),
          underlyingSpotPrice: referenceSpot,
          receivedAt: new Date().toISOString(),
          totals: { callOi, putOi, pcr: callOi > 0 ? putOi / callOi : null },
          data
        }, 200, headers);
      } catch (error) {
        const rateLimited = upstreamRateLimitUntil > Date.now();
        const retryAfterSeconds = rateLimited ? Math.max(1, rateLimitRetrySeconds()) : null;
        return json({
          ok: false, provider: "UPSTOX", index: indexId,
          error: rateLimited ? "UPSTOX_RATE_LIMITED" : "INDEX_OPTION_CHAIN_UNAVAILABLE",
          details: String(error?.message || error).slice(0, 160),
          rateLimited,
          retryAfterSeconds
        }, rateLimited ? 429 : 502,
        rateLimited ? { ...headers, "Retry-After": String(retryAfterSeconds) } : headers);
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
        const upstream = await fetchUpstream(upstreamUrl.toString(), {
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
        // Reuse the compact, cached NSE instrument master. Fetching the full
        // Upstox complete master on every NIFTY futures refresh is unnecessary
        // and can trigger Worker/edge 5xx responses during busy market sessions.
        const instruments = await loadExchangeInstrumentMaster("NSE");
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
          fetchHistoricalCandleCached(historicalUrl, { headers: authHeaders }),
          fetchUpstream(intradayUrl, { headers: authHeaders })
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
          fetchUpstream(historicalUrl, { method: "GET", headers: authHeaders }),
          fetchUpstream(intradayUrl, { method: "GET", headers: authHeaders })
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

    // Fresh executable option quotes for independent six-index paper positions.
    // Instrument keys are revalidated against the official exchange master and
    // must belong to one of the six supported index option underlyings.
    if (url.pathname === "/api/index-option-quotes") {
      if (!env.UPSTOX_ACCESS_TOKEN) {
        return json({ ok: false, provider: "UPSTOX", error: "TOKEN_NOT_CONFIGURED" }, 503, headers);
      }
      const rawKeys = String(url.searchParams.get("instrument_keys") || "");
      const requestedKeys = [...new Set(rawKeys.split(",").map(value => value.trim()).filter(Boolean))];
      if (!requestedKeys.length || requestedKeys.length > 6 ||
          requestedKeys.some(key => key.length > 120 || !/^[A-Za-z0-9_| -]+$/.test(key))) {
        return json({ ok: false, provider: "UPSTOX", error: "INVALID_OPTION_INSTRUMENT_KEYS", max: 6 }, 400, headers);
      }
      try {
        const supportedIndexes = {
          NIFTY: { exchange: "NSE", aliases: ["NIFTY 50", "NIFTY50"] },
          BANKNIFTY: { exchange: "NSE", aliases: ["NIFTY BANK", "BANKNIFTY"] },
          FINNIFTY: { exchange: "NSE", aliases: ["NIFTY FIN SERVICE", "NIFTY FINANCIAL SERVICES", "FINNIFTY"] },
          MIDCPNIFTY: { exchange: "NSE", aliases: ["NIFTY MID SELECT", "NIFTY MIDCAP SELECT", "MIDCPNIFTY"] },
          SENSEX: { exchange: "BSE", aliases: ["SENSEX", "BSE SENSEX"] },
          BANKEX: { exchange: "BSE", aliases: ["BANKEX", "BSE BANKEX"] }
        };
        const masterByExchange = {
          NSE: await loadExchangeInstrumentMaster("NSE"),
          BSE: await loadExchangeInstrumentMaster("BSE")
        };
        const indexKeys = {};
        for (const [index, definition] of Object.entries(supportedIndexes)) {
          const aliases = new Set(definition.aliases.map(value =>
            value.toUpperCase().replace(/[^A-Z0-9]/g, "")));
          const matches = masterByExchange[definition.exchange].filter(row =>
            String(row?.segment || "").toUpperCase() === definition.exchange + "_INDEX" &&
            typeof row?.instrument_key === "string" &&
            [row.trading_symbol, row.name, row.short_name, row.underlying_symbol].some(value =>
              aliases.has(String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, ""))));
          if (matches.length === 1) indexKeys[index] = matches[0].instrument_key;
        }

        const resolved = [];
        for (const key of requestedKeys) {
          const matches = ["NSE", "BSE"].flatMap(exchange =>
            masterByExchange[exchange].filter(row => row?.instrument_key === key));
          if (matches.length !== 1) {
            return json({ ok: false, provider: "UPSTOX", error: "OPTION_INSTRUMENT_NOT_FOUND_OR_AMBIGUOUS",
              instrumentKey: key, matchCount: matches.length }, 422, headers);
          }
          const instrument = matches[0];
          const exchange = String(instrument.segment || "").toUpperCase().startsWith("NSE_") ? "NSE" :
            String(instrument.segment || "").toUpperCase().startsWith("BSE_") ? "BSE" : null;
          const optionType = String(instrument.instrument_type || instrument.option_type || "").toUpperCase();
          const index = Object.keys(supportedIndexes).find(name =>
            supportedIndexes[name].exchange === exchange &&
            indexKeys[name] && instrument.underlying_key === indexKeys[name]);
          const expiryMs = Number(instrument.expiry);
          const expiry = Number.isFinite(expiryMs) ? istDateString(new Date(expiryMs)) : "";
          if (!exchange || String(instrument.segment || "").toUpperCase() !== exchange + "_FO" ||
              !["CE", "PE"].includes(optionType) || !index ||
              !Number.isFinite(expiryMs) || expiry < istDateString(new Date()) ||
              !Number.isInteger(Number(instrument.lot_size)) || Number(instrument.lot_size) <= 0) {
            return json({ ok: false, provider: "UPSTOX", error: "OPTION_INSTRUMENT_NOT_SUPPORTED",
              instrumentKey: key }, 422, headers);
          }
          resolved.push({
            instrumentKey: key, index, exchange, optionType, expiry,
            lotSize: Number(instrument.lot_size),
            symbol: String(instrument.trading_symbol || instrument.name || key)
          });
        }

        const quoteUrl = new URL("https://api.upstox.com/v3/market-quote/quotes");
        quoteUrl.searchParams.set("instrument_key", requestedKeys.join(","));
        const upstream = await fetchUpstream(quoteUrl.toString(), {
          method: "GET",
          headers: {
            "Accept": "application/json",
            "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN
          }
        });
        const body = await upstream.json().catch(() => ({}));
        if (!upstream.ok || body?.status !== "success" || !body?.data || typeof body.data !== "object") {
          const rateLimited = upstream.status === 429;
          const retryAfterSeconds = rateLimited ? Math.max(1, rateLimitRetrySeconds()) : null;
          return json({
            ok: false, provider: "UPSTOX",
            error: rateLimited ? "UPSTOX_RATE_LIMITED" : "OPTION_QUOTE_UPSTREAM_FAILED",
            upstreamStatus: upstream.status, retryAfterSeconds
          }, rateLimited ? 429 : (upstream.status >= 400 ? upstream.status : 502),
          rateLimited ? { ...headers, "Retry-After": String(retryAfterSeconds) } : headers);
        }

        const quotes = {};
        for (const contract of resolved) {
          const quote = findQuoteForInstrumentKey(body.data, contract.instrumentKey);
          const bid = Array.isArray(quote?.depth?.buy) ? quote.depth.buy[0] : null;
          const ask = Array.isArray(quote?.depth?.sell) ? quote.depth.sell[0] : null;
          const stamp = quote?.timestamp;
          if (!quote || !stamp || !Number.isFinite(Date.parse(stamp))) continue;
          quotes[contract.instrumentKey] = {
            ...contract,
            timestamp: stamp,
            lastPrice: Number(quote.last_price),
            bidPrice: Number(bid?.price),
            bidQty: Number(bid?.quantity),
            askPrice: Number(ask?.price),
            askQty: Number(ask?.quantity),
            volume: Number(quote.volume),
            oi: Number(quote.oi)
          };
        }
        return json({
          ok: true, provider: "UPSTOX",
          receivedAt: new Date().toISOString(),
          requestedQuotes: requestedKeys.length,
          matchedQuotes: Object.keys(quotes).length,
          quotes
        }, 200, headers);
      } catch (error) {
        return json({
          ok: false, provider: "UPSTOX", error: "OPTION_QUOTE_LOOKUP_FAILED",
          details: String(error?.message || error).slice(0, 180)
        }, 503, headers);
      }
    }

    // Official daily close for all six dashboard indices. Never substitute an intraday candle close.
    // Use the batched daily OHLC snapshot first, then exact-index historical daily candles for gaps.
    if (url.pathname === "/api/index-official-closes") {
      if (!env.UPSTOX_ACCESS_TOKEN) {
        return json({ ok: false, provider: "UPSTOX", error: "TOKEN_NOT_CONFIGURED" }, 503, headers);
      }
      const supportedIndexes = {
        NIFTY: { exchange: "NSE", aliases: ["NIFTY 50", "NIFTY50"] },
        BANKNIFTY: { exchange: "NSE", aliases: ["NIFTY BANK", "BANKNIFTY"] },
        FINNIFTY: { exchange: "NSE", aliases: ["NIFTY FIN SERVICE", "NIFTY FINANCIAL SERVICES", "FINNIFTY"] },
        MIDCPNIFTY: { exchange: "NSE", aliases: ["NIFTY MID SELECT", "NIFTY MIDCAP SELECT", "MIDCPNIFTY"] },
        SENSEX: { exchange: "BSE", aliases: ["SENSEX", "BSE SENSEX"] },
        BANKEX: { exchange: "BSE", aliases: ["BANKEX", "BSE BANKEX"] }
      };
      try {
        const [nseMaster, bseMaster] = await Promise.all([
          loadExchangeInstrumentMaster("NSE"),
          loadExchangeInstrumentMaster("BSE")
        ]);
        const masters = { NSE: nseMaster, BSE: bseMaster };
        const resolved = {};
        for (const [indexId, target] of Object.entries(supportedIndexes)) {
          const aliases = new Set(target.aliases.map(value => value.toUpperCase().replace(/[^A-Z0-9]/g, "")));
          const matches = masters[target.exchange].filter(row =>
            String(row?.segment || "").toUpperCase() === target.exchange + "_INDEX" &&
            typeof row?.instrument_key === "string" &&
            [row.trading_symbol, row.name, row.short_name, row.underlying_symbol]
              .some(value => aliases.has(String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "")))
          );
          if (matches.length !== 1) {
            return json({
              ok: false, provider: "UPSTOX",
              error: matches.length ? "AMBIGUOUS_INDEX_INSTRUMENT" : "INDEX_INSTRUMENT_NOT_FOUND",
              index: indexId, matchCount: matches.length
            }, 503, headers);
          }
          resolved[indexId] = matches[0].instrument_key;
        }

        const authHeaders = {
          "Accept": "application/json",
          "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN
        };
        const ohlcUrl = new URL("https://api.upstox.com/v3/market-quote/ohlc");
        ohlcUrl.searchParams.set("interval", "1d");
        ohlcUrl.searchParams.set("instrument_key", Object.values(resolved).join(","));
        const [ohlcResponse, nseStatusResult, bseStatusResult] = await Promise.all([
          fetchUpstream(ohlcUrl.toString(), { headers: authHeaders }),
          ...["NSE", "BSE"].map(async exchange => {
            try {
              const response = await fetchUpstream("https://api.upstox.com/v2/market/status/" + exchange, {
                headers: authHeaders
              });
              const body = await response.json().catch(() => ({}));
              const status = String(body?.data?.status || "").toUpperCase();
              if (!response.ok || body?.status !== "success" || body?.data?.exchange !== exchange ||
                  !["NORMAL_OPEN", "NORMAL_CLOSE", "PRE_OPEN_START", "PRE_OPEN_END", "CLOSING_START", "CLOSING_END"].includes(status)) {
                return { exchange, open: null, status: "UNKNOWN", checkedAt: new Date().toISOString() };
              }
              return {
                exchange, open: status === "NORMAL_OPEN", status,
                checkedAt: new Date().toISOString()
              };
            } catch {
              return { exchange, open: null, status: "UNKNOWN", checkedAt: new Date().toISOString() };
            }
          })
        ]);

        const ohlcBody = await ohlcResponse.json().catch(() => ({}));
        const ohlcUsable = ohlcResponse.ok &&
          ["success", "partial_success"].includes(String(ohlcBody?.status || "").toLowerCase());
        const quoteData = ohlcUsable && ohlcBody?.data && typeof ohlcBody.data === "object"
          ? ohlcBody.data : {};
        const indices = {};
        const unresolved = [];

        for (const [indexId, instrumentKey] of Object.entries(resolved)) {
          const quote = findQuoteForInstrumentKey(quoteData, instrumentKey);
          const candidates = [
            { kind: "CURRENT_SESSION", row: quote?.live_ohlc },
            { kind: "PREVIOUS_SESSION", row: quote?.prev_ohlc }
          ].map(item => {
            const rawTimestamp = Number(item.row?.ts);
            const timestamp = Number.isFinite(rawTimestamp) && rawTimestamp > 0
              ? (rawTimestamp < 1e12 ? rawTimestamp * 1000 : rawTimestamp) : NaN;
            const close = Number(item.row?.close);
            return {
              kind: item.kind, close, timestamp,
              sessionDate: Number.isFinite(timestamp) ? istDateString(new Date(timestamp)) : null
            };
          }).filter(item =>
            Number.isFinite(item.close) && item.close > 0 &&
            Number.isFinite(item.timestamp) && item.timestamp > 0 &&
            item.timestamp <= Date.now() + 30000 && item.sessionDate
          ).sort((a, b) => b.timestamp - a.timestamp);

          const latest = candidates[0] || null;
          const previous = latest
            ? candidates.find(item => item.timestamp < latest.timestamp) || null
            : null;
          indices[indexId] = {
            instrumentKey,
            officialClose: latest?.close ?? null,
            previousClose: previous?.close ?? null,
            previousSessionDate: previous?.sessionDate ?? null,
            previousSessionTimestamp: previous?.timestamp ?? null,
            sessionDate: latest?.sessionDate ?? null,
            sessionTimestamp: latest?.timestamp ?? null,
            dailyCandle: latest?.kind ?? null,
            source: latest ? "UPSTOX_OFFICIAL_DAILY_OHLC" : "UNAVAILABLE",
            previousCloseSource: previous ? "UPSTOX_OFFICIAL_DAILY_OHLC" : null
          };
          if (!latest || !previous) {
            unresolved.push({ indexId, instrumentKey, existingSessionDate: latest?.sessionDate || null });
          }
        }

        // If the quote snapshot omits an index or returns partial data, query
        // that exact index's daily history. This yields a completed exchange
        // daily candle and avoids substituting an intraday 5-minute close.
        const toDate = istDateString(new Date());
        const fromDate = subtractCalendarDays(toDate, 14);
        const historicalResults = await Promise.all(unresolved.map(async item => {
          try {
            const historyUrl = "https://api.upstox.com/v3/historical-candle/" +
              encodeURIComponent(item.instrumentKey) + "/days/1/" + toDate + "/" + fromDate;
            const response = await fetchHistoricalCandleCached(historyUrl, { headers: authHeaders }, 18000);
            const body = await response.json().catch(() => ({}));
            if (!response.ok || body?.status !== "success" || !Array.isArray(body?.data?.candles)) {
              return { ...item, error: body?.errors?.[0]?.message || body?.error || "HISTORICAL_DAILY_CANDLE_UNAVAILABLE" };
            }
            const candles = body.data.candles.map(row => {
              const rawTime = row?.[0];
              const timestamp = typeof rawTime === "number" ? rawTime : Date.parse(String(rawTime || ""));
              return {
                timestamp,
                sessionDate: Number.isFinite(timestamp) ? istDateString(new Date(timestamp)) : null,
                close: Number(row?.[4])
              };
            }).filter(row =>
              Number.isFinite(row.timestamp) && row.timestamp > 0 &&
              row.timestamp <= Date.now() + 30000 &&
              Number.isFinite(row.close) && row.close > 0 && row.sessionDate
            ).sort((a, b) => b.timestamp - a.timestamp);
            const latest = candles[0] || null;
            const closeDate = item.existingSessionDate || latest?.sessionDate || null;
            const previous = closeDate
              ? candles.find(row => row.sessionDate < closeDate) || null
              : candles[1] || null;
            return latest ? { ...item, latest, previous } : { ...item, error: "HISTORICAL_DAILY_CANDLE_EMPTY" };
          } catch (error) {
            return { ...item, error: String(error?.message || error).slice(0, 120) };
          }
        }));

        for (const result of historicalResults) {
          const existing = indices[result.indexId] || {
            instrumentKey: result.instrumentKey,
            officialClose: null,
            previousClose: null
          };
          if (!result.latest && !existing.officialClose) {
            existing.fallbackError = result.error || "HISTORICAL_DAILY_CANDLE_UNAVAILABLE";
            indices[result.indexId] = existing;
            continue;
          }
          if (!existing.officialClose && result.latest) {
            existing.officialClose = result.latest.close;
            existing.sessionDate = result.latest.sessionDate;
            existing.sessionTimestamp = result.latest.timestamp;
            existing.dailyCandle = "HISTORICAL_DAILY_CANDLE";
            existing.source = "UPSTOX_HISTORICAL_DAILY_CANDLE";
          }
          if (!existing.previousClose && result.previous) {
            existing.previousClose = result.previous.close;
            existing.previousSessionDate = result.previous.sessionDate;
            existing.previousSessionTimestamp = result.previous.timestamp;
            existing.previousCloseSource = "UPSTOX_HISTORICAL_DAILY_CANDLE";
          }
          if (!existing.previousClose) {
            existing.previousCloseError = result.error || "PREVIOUS_DAILY_CLOSE_UNAVAILABLE";
          }
          indices[result.indexId] = existing;
        }

        const marketStatuses = {
          NSE: nseStatusResult,
          BSE: bseStatusResult
        };
        const matchedCloses = Object.values(indices).filter(row =>
          Number.isFinite(Number(row?.officialClose)) && Number(row.officialClose) > 0 &&
          /^\d{4}-\d{2}-\d{2}$/.test(String(row?.sessionDate || ""))
        ).length;
        return json({
          ok: true, provider: "UPSTOX", source: "UPSTOX_OFFICIAL_DAILY_CLOSE",
          receivedAt: new Date().toISOString(),
          matchedCloses, expectedCloses: Object.keys(resolved).length,
          ohlcStatus: ohlcUsable ? String(ohlcBody.status) :
            "HTTP_" + ohlcResponse.status + "_" + String(ohlcBody?.errors?.[0]?.message || ohlcBody?.error || "UNAVAILABLE"),
          marketStatuses, indices
        }, 200, { ...headers, "Cache-Control": "no-store" });
      } catch (error) {
        const rateLimited = upstreamRateLimitUntil > Date.now();
        const retryAfterSeconds = rateLimited ? Math.max(1, rateLimitRetrySeconds()) : null;
        return json({
          ok: false, provider: "UPSTOX",
          error: rateLimited ? "UPSTOX_RATE_LIMITED" : "INDEX_OFFICIAL_CLOSE_UNAVAILABLE",
          details: String(error?.message || error).slice(0, 180),
          rateLimited, retryAfterSeconds
        }, rateLimited ? 429 : 503,
        rateLimited ? { ...headers, "Retry-After": String(retryAfterSeconds) } : headers);
      }
    }

    // One batched quote request keeps all six index cards in sync on dashboard load.
    if (url.pathname === "/api/index-overview") {
      if (!env.UPSTOX_ACCESS_TOKEN) {
        return json({ ok: false, provider: "UPSTOX", error: "TOKEN_NOT_CONFIGURED" }, 503, headers);
      }
      const supportedIndexes = {
        NIFTY: { exchange: "NSE", aliases: ["NIFTY 50", "NIFTY50"] },
        BANKNIFTY: { exchange: "NSE", aliases: ["NIFTY BANK", "BANKNIFTY"] },
        FINNIFTY: { exchange: "NSE", aliases: ["NIFTY FIN SERVICE", "NIFTY FINANCIAL SERVICES", "FINNIFTY"] },
        MIDCPNIFTY: { exchange: "NSE", aliases: ["NIFTY MID SELECT", "NIFTY MIDCAP SELECT", "MIDCPNIFTY"] },
        SENSEX: { exchange: "BSE", aliases: ["SENSEX", "BSE SENSEX"] },
        BANKEX: { exchange: "BSE", aliases: ["BANKEX", "BSE BANKEX"] }
      };
      try {
        const [nseMaster, bseMaster] = await Promise.all([
          loadExchangeInstrumentMaster("NSE"),
          loadExchangeInstrumentMaster("BSE")
        ]);
        const masters = { NSE: nseMaster, BSE: bseMaster };
        const resolved = {};
        for (const [indexId, target] of Object.entries(supportedIndexes)) {
          const aliases = new Set(target.aliases.map(value => value.toUpperCase().replace(/[^A-Z0-9]/g, "")));
          const matches = masters[target.exchange].filter(row =>
            String(row?.segment || "").toUpperCase() === target.exchange + "_INDEX" &&
            typeof row?.instrument_key === "string" &&
            [row.trading_symbol, row.name, row.short_name, row.underlying_symbol]
              .some(value => aliases.has(String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "")))
          );
          if (matches.length !== 1) {
            return json({ ok: false, provider: "UPSTOX", error: matches.length
              ? "AMBIGUOUS_INDEX_INSTRUMENT" : "INDEX_INSTRUMENT_NOT_FOUND",
              index: indexId, matchCount: matches.length }, 503, headers);
          }
          resolved[indexId] = matches[0].instrument_key;
        }
        const keys = Object.values(resolved);
        const upstreamUrl = new URL("https://api.upstox.com/v3/market-quote/ltp");
        upstreamUrl.searchParams.set("instrument_key", keys.join(","));
        const upstream = await fetchUpstream(upstreamUrl.toString(), {
          method: "GET",
          headers: {
            "Accept": "application/json",
            "Authorization": "Bearer " + env.UPSTOX_ACCESS_TOKEN
          }
        });
        const bodyText = await upstream.text();
        let quoteBody;
        try { quoteBody = JSON.parse(bodyText); }
        catch { quoteBody = { message: "Unexpected response from Upstox." }; }
        if (!upstream.ok || quoteBody?.status !== "success") {
          return json({ ok: false, provider: "UPSTOX", error: "INDEX_OVERVIEW_UPSTREAM_FAILED",
            upstreamStatus: upstream.status, details: quoteBody }, upstream.status >= 400 ? upstream.status : 502, headers);
        }
        const quoteData = quoteBody?.data || {};
        const indices = {};
        let matchedQuotes = 0;
        for (const [indexId, instrumentKey] of Object.entries(resolved)) {
          const quote = findQuoteForInstrumentKey(quoteData, instrumentKey);
          const lastPrice = Number(quote?.last_price ?? quote?.lastPrice ?? quote?.ltp);
          const previousClose = Number(quote?.cp);
          const validPrice = Number.isFinite(lastPrice) && lastPrice > 0;
          if (quote && validPrice) matchedQuotes++;
          indices[indexId] = {
            instrumentKey,
            lastPrice: validPrice ? lastPrice : null,
            previousClose: Number.isFinite(previousClose) && previousClose > 0 ? previousClose : null,
            quoteMatched: Boolean(quote && validPrice)
          };
        }
        return json({
          ok: true, provider: "UPSTOX", receivedAt: new Date().toISOString(),
          matchedQuotes, expectedQuotes: Object.keys(resolved).length, indices
        }, 200, headers);
      } catch (error) {
        return json({ ok: false, provider: "UPSTOX", error: "INDEX_OVERVIEW_UNAVAILABLE",
          details: String(error?.message || error).slice(0, 180) }, 503, headers);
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
      const upstream = await fetchUpstream(upstreamUrl.toString(), {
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

export default {
  fetch: handleWorkerRequest,
  scheduled(_controller, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        await startBackgroundFeedCollector(env);
      } catch (error) {
        console.error("Background feed collector start failed:", String(error?.message || error).slice(0, 160));
      }
      try {
        await runScheduledBackgroundSignalScan(env, ctx);
      } catch (error) {
        console.error("Background signal scan dispatch failed:", String(error?.message || error).slice(0, 160));
      }
    })());
  }
};
