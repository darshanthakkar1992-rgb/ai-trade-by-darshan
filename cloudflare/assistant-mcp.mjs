const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
]);

const TOOL = Object.freeze({
  name: "get_app_operational_status",
  title: "Get AI TRADE BY DARSHAN operational status",
  description: "Returns only service and background-feed connection health. It does not return market prices, candles, option-chain data, BUY CE/BUY PE signals, paper positions, credentials, or account information.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false
  }
});

export function sanitizeAssistantHealth(value = {}) {
  const allowed = (candidate, choices, fallback) =>
    choices.includes(candidate) ? candidate : fallback;
  return Object.freeze({
    application: "AI TRADE BY DARSHAN",
    serviceStatus: allowed(value.serviceStatus, ["RUNNING"], "UNKNOWN"),
    backgroundCollector: allowed(value.backgroundCollector, ["RUNNING", "WAITING"], "UNKNOWN"),
    upstreamConnection: allowed(value.upstreamConnection, ["CONNECTED", "DISCONNECTED"], "UNKNOWN"),
    feedActivity: allowed(value.feedActivity, ["RECENT", "STALE_OR_NOT_RECEIVED"], "UNKNOWN"),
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
