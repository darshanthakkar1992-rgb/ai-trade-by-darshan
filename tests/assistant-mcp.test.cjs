"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");

const moduleUrl = pathToFileURL(require("node:path").resolve("cloudflare/assistant-mcp.mjs")).href;

test("assistant health is strictly allow-listed and cannot leak market or account fields", async () => {
  const { sanitizeAssistantHealth } = await import(moduleUrl);
  const result = sanitizeAssistantHealth({
    serviceStatus: "RUNNING",
    backgroundCollector: "RUNNING",
    upstreamConnection: "CONNECTED",
    feedActivity: "RECENT",
    ltp: 25400,
    optionChain: [{ strike: 25400 }],
    accessToken: "must-not-appear",
    signal: "BUY CE"
  });
  assert.deepEqual(result, {
    application: "AI TRADE BY DARSHAN",
    serviceStatus: "RUNNING",
    backgroundCollector: "RUNNING",
    upstreamConnection: "CONNECTED",
    feedActivity: "RECENT",
    backgroundScan: {
      status: "UNKNOWN",
      generatedAt: null,
      attemptedAt: null,
      ageSeconds: null,
      fiveMinuteReady: 0,
      optionsReady: 0,
      futuresVwapReady: 0,
      weightedBreadthReady: 0,
      indexes: ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"].map(index => ({
        index,
        fiveMinuteStatus: "NOT_AVAILABLE",
        fiveMinuteReason: null,
        optionsStatus: "NOT_AVAILABLE",
        futuresStatus: "NOT_AVAILABLE",
        breadthStatus: "NOT_AVAILABLE",
        weightedBreadthReady: false,
        optionsReady: false,
        futuresVwapReady: false
      }))
    },
    signalEngine: "BROWSER_AND_BACKGROUND",
    assistantMarketDataAccess: "DISABLED",
    brokerOrders: "DISABLED"
  });
  assert.equal(JSON.stringify(result).includes("25400"), false);
  assert.equal(JSON.stringify(result).includes("must-not-appear"), false);
});

test("MCP initialize negotiates a supported protocol version", async () => {
  const { handleAssistantMcpRequest } = await import(moduleUrl);
  const request = new Request("https://example.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" }
    })
  });
  const response = await handleAssistantMcpRequest(request, async () => ({}));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.result.protocolVersion, "2025-03-26");
  assert.equal(body.result.serverInfo.name, "ai-trade-by-darshan-health");
});

test("MCP tools/list exposes only the operational health tool", async () => {
  const { handleAssistantMcpRequest } = await import(moduleUrl);
  const request = new Request("https://example.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
  });
  const response = await handleAssistantMcpRequest(request, async () => ({}));
  const body = await response.json();
  assert.equal(body.result.tools.length, 1);
  assert.equal(body.result.tools[0].name, "get_app_operational_status");
  assert.match(body.result.tools[0].description, /does not return market prices/);
});

test("MCP tool call returns only sanitized operational health", async () => {
  const { handleAssistantMcpRequest } = await import(moduleUrl);
  const request = new Request("https://example.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "health-1",
      method: "tools/call",
      params: { name: "get_app_operational_status", arguments: {} }
    })
  });
  const response = await handleAssistantMcpRequest(request, async () => ({
    serviceStatus: "RUNNING",
    backgroundCollector: "RUNNING",
    upstreamConnection: "CONNECTED",
    feedActivity: "RECENT",
    prices: [1, 2, 3],
    selectedSignal: "BUY PE",
    backgroundScan: {
      status: "COMPLETED",
      generatedAt: "2026-12-24T10:00:00.000Z",
      attemptedAt: "2026-12-24T09:59:00.000Z",
      ageSeconds: 60,
      indexes: [
        {
          index: "NIFTY",
          fiveMinuteStatus: "READY",
          fiveMinuteReason: "private key NSE_INDEX|NIFTY",
          optionsStatus: "TWO_EXPIRIES_READY",
          futuresStatus: "READY",
          breadthStatus: "WEIGHTED_READY",
          weightedBreadthReady: true,
          optionsReady: true,
          futuresVwapReady: true,
          lastPrice: 25000,
          signalStatus: "BUY CE",
          directionalBias: "BULLISH BIAS",
          selectedContract: "25000 CE"
        },
        { index: "UNTRUSTED", fiveMinuteStatus: "READY" }
      ]
    }
  }));
  const body = await response.json();
  assert.equal(body.id, "health-1");
  assert.equal(body.result.structuredContent.backgroundCollector, "RUNNING");
  assert.equal(body.result.structuredContent.signalEngine, "BROWSER_AND_BACKGROUND");
  assert.equal(body.result.structuredContent.backgroundScan.fiveMinuteReady, 1);
  assert.equal(body.result.structuredContent.backgroundScan.weightedBreadthReady, 1);
  assert.equal(body.result.structuredContent.backgroundScan.indexes.length, 6);
  assert.equal(body.result.structuredContent.backgroundScan.indexes[0].fiveMinuteReason, "private key [instrument]");
  assert.doesNotMatch(body.result.content[0].text, /BUY PE|BUY CE|prices|1,2,3|25000|UNTRUSTED|NSE_INDEX\|NIFTY|BULLISH BIAS/);
});

test("MCP notifications receive an empty accepted response", async () => {
  const { handleAssistantMcpRequest } = await import(moduleUrl);
  const request = new Request("https://example.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
  });
  const response = await handleAssistantMcpRequest(request, async () => ({}));
  assert.equal(response.status, 202);
  assert.equal(await response.text(), "");
});

test("background collector is scheduled and remains active without browser clients", () => {
  const worker = fs.readFileSync("cloudflare/worker.js", "utf8");
  const wrangler = fs.readFileSync("cloudflare/wrangler.toml", "utf8");
  assert.ok(wrangler.includes('crons = ["*/2 * * * *"]'));
  assert.ok(worker.includes("scheduled(_controller, env, ctx)"));
  assert.ok(worker.includes("this.collectorEnabled"));
  assert.ok(worker.includes('this.state.storage.put("lastFeedMessageAt"'));
  assert.ok(worker.includes("this.state.getWebSockets().length === 0 && this.feedLeaseUntil <= Date.now() && !this.collectorEnabled"));
});

test("public assistant health is before auth while market-data routes remain protected", () => {
  const worker = fs.readFileSync("cloudflare/worker.js", "utf8");
  const healthRoute = worker.indexOf('if (url.pathname === "/api/assistant/health")');
  const mcpRoute = worker.indexOf('if (url.pathname === "/mcp")');
  const authGate = worker.indexOf("const authenticated = await hasValidSession");
  const marketDataRoute = worker.indexOf('if (url.pathname === "/api/index-candles")');
  assert.ok(mcpRoute >= 0 && authGate > mcpRoute, "MCP must be before owner auth");
  assert.ok(healthRoute >= 0 && authGate > healthRoute, "assistant health must be before owner auth");
  assert.ok(marketDataRoute > authGate, "market-data routes must remain behind owner auth");
  assert.ok(worker.includes("if (!authenticated)"));
  assert.ok(worker.includes("Public assistant endpoint is deliberately limited to operational status"));
  assert.ok(worker.includes("/internal/scanner/latest"));
  assert.ok(worker.includes("fiveMinuteReason: reason"));
  assert.ok(worker.includes("weightedBreadthReady: row?.breadthSignalGrade === true"));
});

test("background signal snapshots stay behind owner auth and expire before being shown as actionable", () => {
  const worker = fs.readFileSync("cloudflare/worker.js", "utf8");
  const route = worker.indexOf('if (url.pathname === "/api/background-signals")');
  const authGate = worker.indexOf("const authenticated = await hasValidSession");
  const claim = worker.indexOf('internalUrl.pathname === "/internal/scanner/claim"');
  const save = worker.indexOf('internalUrl.pathname === "/internal/scanner/save"');
  assert.ok(route > authGate, "background signals must be behind owner authentication");
  assert.ok(claim >= 0 && save > claim, "background scan lock and private snapshot storage must exist");
  assert.ok(worker.includes("ageMs <= 120000"));
  assert.ok(worker.includes("BACKGROUND_SIGNAL_VALIDATION_EXPIRED"));
  assert.ok(worker.includes("BROWSER_CONNECTED_DURING_SCAN"));
  assert.ok(worker.includes('rejected?.reason === "BROWSER_CONNECTED_DURING_SCAN"'));
  assert.ok(worker.includes('JSON.stringify({ status: "SKIPPED", reason: "BROWSER_ACTIVE" })'));
  assert.ok(worker.includes('url.pathname === "/api/background-scan-heartbeat"'));
  assert.ok(worker.includes("BACKGROUND_BROWSER_HEARTBEAT_TTL_MS"));
  assert.ok(worker.includes("dashboardHeartbeatAt"));
  assert.ok(worker.includes("LEGACY_BROWSER_SESSION"));
  assert.ok(worker.includes('internalUrl.pathname === "/internal/scanner/status"'));
  assert.ok(worker.includes('status: "COMPLETED"'));
  assert.ok(worker.includes('status: "FAILED"'));
  assert.ok(worker.includes('status: "SKIPPED"'));
  assert.ok(worker.includes("latestBackgroundScanStatus"));
  const dashboard = fs.readFileSync("index.html", "utf8");
  assert.ok(dashboard.includes("BACKGROUND SCAN FAILED"));
  assert.ok(dashboard.includes("Last attempt: "));
  assert.ok(worker.includes("this.state.getWebSockets().filter(socket => socket.readyState === WebSocket.OPEN).length"));
});
