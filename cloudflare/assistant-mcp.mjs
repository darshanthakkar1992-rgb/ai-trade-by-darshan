const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
]);

const BACKGROUND_INDEXES = Object.freeze([
  "NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"
]);

const TOOL = Object.freeze({
  name: "get_app_operational_status",
  title: "Get AI TRADE BY DARSHAN operational status",
  description: "Returns service and background-feed health plus six-index feed-readiness states and concise upstream failure reasons. It never returns market prices, candles, option-chain rows, directional bias, BUY CE/BUY PE signals, paper positions, credentials, or account information.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false
  }
});

function safeDiagnosticText(value, fallback = null) {
  if (typeof value !== "string" || !value.trim()) return fallback;
  return value.replace(/\s+/g, " ")
    .replace(/(?:NSE|BSE)_(?:INDEX|EQ|FO)\|[^\s,;]+/gi, "[instrument]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
    .replace(/\b(access[_ -]?token|authorization|password)\s*[:=]\s*[^,\s;]+/gi, "$1=[redacted]")
    .replace(/[<>]/g, "")
    .slice(0, 180);
}

function safeIsoTimestamp(value) {
  const time = Date.parse(value || "");
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function sanitizeBackgroundScan(value) {
  const sourceRows = Array.isArray(value?.indexes) ? value.indexes : [];
  const byIndex = new Map(sourceRows
    .filter(row => BACKGROUND_INDEXES.includes(row?.index))
    .map(row => [row.index, row]));
  const indexes = BACKGROUND_INDEXES.map(index => {
    const row = byIndex.get(index) || {};
    return {
      index,
      fiveMinuteStatus: safeDiagnosticText(row.fiveMinuteStatus, "NOT_AVAILABLE"),
      fiveMinuteReason: safeDiagnosticText(row.fiveMinuteReason),
      optionsStatus: safeDiagnosticText(row.optionsStatus, "NOT_AVAILABLE"),
      futuresStatus: safeDiagnosticText(row.futuresStatus, "NOT_AVAILABLE"),
      breadthStatus: safeDiagnosticText(row.breadthStatus, "NOT_AVAILABLE"),
      weightedBreadthReady: row.weightedBreadthReady === true,
      optionsReady: row.optionsReady === true,
      futuresVwapReady: row.futuresVwapReady === true
    };
  });
  const statuses = ["RUNNING", "COMPLETED", "FAILED", "SKIPPED"];
  const generatedAt = safeIsoTimestamp(value?.generatedAt);
  const attemptedAt = safeIsoTimestamp(value?.attemptedAt);
  const suppliedAge = Number(value?.ageSeconds);
  const ageSeconds = generatedAt
    ? Math.max(0, Math.min(86400, Math.floor(Number.isFinite(suppliedAge) ? suppliedAge : 0)))
    : null;
  return Object.freeze({
    status: statuses.includes(value?.status) ? value.status : "UNKNOWN",
    generatedAt,
    attemptedAt,
    ageSeconds,
    fiveMinuteReady: indexes.filter(row => row.fiveMinuteStatus === "READY").length,
    optionsReady: indexes.filter(row => row.optionsReady).length,
    futuresVwapReady: indexes.filter(row => row.futuresVwapReady).length,
    weightedBreadthReady: indexes.filter(row => row.weightedBreadthReady).length,
    indexes
  });
}

export function sanitizeAssistantHealth(value = {}) {
  const allowed = (candidate, choices, fallback) =>
    choices.includes(candidate) ? candidate : fallback;
  return Object.freeze({
    application: "AI TRADE BY DARSHAN",
    serviceStatus: allowed(value.serviceStatus, ["RUNNING"], "UNKNOWN"),
    backgroundCollector: allowed(value.backgroundCollector, ["RUNNING", "WAITING"], "UNKNOWN"),
    upstreamConnection: allowed(value.upstreamConnection, ["CONNECTED", "DISCONNECTED"], "UNKNOWN"),
    feedActivity: allowed(value.feedActivity, ["RECENT", "STALE_OR_NOT_RECEIVED"], "UNKNOWN"),
    backgroundScan: sanitizeBackgroundScan(value.backgroundScan),
    signalEngine: "BROWSER_AND_BACKGROUND",
    assistantMarketDataAccess: "DISABLED",
    brokerOrders: "DISABLED"
  });
}
function jsonResponse(body, status = 200, protocolVersion = "2025-06-18") {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Accept, MCP-Protocol-Version",
      "MCP-Protocol-Version": protocolVersion
    }
  });
}

export async function handleAssistantMcpRequest(request, getHealth) {
  if (request.method !== "POST") {
    return jsonResponse({ error: "POST_REQUIRED" }, 405);
  }

  let message;
  try {
    const raw = await request.text();
    if (raw.length > 16000) return jsonResponse({ error: "REQUEST_TOO_LARGE" }, 413);
    message = JSON.parse(raw);
  } catch {
    return jsonResponse({ error: "INVALID_JSON" }, 400);
  }

  if (!message || Array.isArray(message) || message.jsonrpc !== "2.0" ||
      typeof message.method !== "string") {
    return jsonResponse({
      jsonrpc: "2.0",
      id: message?.id ?? null,
      error: { code: -32600, message: "Invalid Request" }
    }, 400);
  }

  const id = Object.prototype.hasOwnProperty.call(message, "id") ? message.id : null;
  const requestedVersion = message.params?.protocolVersion;
  const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
    ? requestedVersion : "2025-06-18";

  if (message.method.startsWith("notifications/")) {
    return new Response(null, {
      status: 202,
      headers: {
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Accept, MCP-Protocol-Version"
      }
    });
  }

  if (message.method === "initialize") {
    return jsonResponse({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "ai-trade-by-darshan-health", version: "1.0.0" },
        instructions: "Operational health only. No market data or trading signals are exposed."
      }
    }, 200, protocolVersion);
  }

  if (message.method === "ping") {
    return jsonResponse({ jsonrpc: "2.0", id, result: {} }, 200, protocolVersion);
  }

  if (message.method === "tools/list") {
    return jsonResponse({
      jsonrpc: "2.0",
      id,
      result: { tools: [TOOL] }
    }, 200, protocolVersion);
  }

  if (message.method === "tools/call") {
    if (message.params?.name !== TOOL.name) {
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: "Unknown tool." }],
          isError: true
        }
      }, 200, protocolVersion);
    }
    try {
      const health = sanitizeAssistantHealth(await getHealth());
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(health) }],
          structuredContent: health,
          isError: false
        }
      }, 200, protocolVersion);
    } catch {
      const health = sanitizeAssistantHealth({});
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(health) }],
          structuredContent: health,
          isError: true
        }
      }, 200, protocolVersion);
    }
  }

  return jsonResponse({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: "Method not found" }
  }, 200, protocolVersion);
}
