"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");

const worker = fs.readFileSync("cloudflare/worker.js", "utf8");
const scanner = fs.readFileSync("cloudflare/public/multi-market-scanner.js", "utf8");

test("one browser tab owns the live scanner lease across devices", () => {
  assert.ok(worker.includes('internalUrl.pathname === "/internal/scanner/client-heartbeat"'));
  assert.ok(worker.includes('this.state.storage.get("browserScannerLease")'));
  assert.ok(worker.includes('this.state.storage.put("browserScannerLease", { clientId, expiresAt })'));
  assert.ok(worker.includes('scannerOwner: false'));
  assert.ok(worker.includes('scannerOwner: true'));
  assert.ok(worker.includes("currentLease.clientId !== clientId"));
  assert.ok(worker.includes("BACKGROUND_BROWSER_HEARTBEAT_TTL_MS"));
  assert.ok(worker.includes("withScannerCoordinationLock(callback)"));
  const heartbeat = worker.slice(
    worker.indexOf('internalUrl.pathname === "/internal/scanner/client-heartbeat"'),
    worker.indexOf('internalUrl.pathname === "/internal/scanner/claim"')
  );
  assert.ok(heartbeat.includes("this.withScannerCoordinationLock"));
});

test("scheduled background scan yields while a browser scanner lease is fresh", () => {
  const claim = worker.indexOf('internalUrl.pathname === "/internal/scanner/claim"');
  const heartbeatRead = worker.indexOf('this.state.storage.get("dashboardHeartbeatAt")', claim);
  const browserActive = worker.indexOf('reason: "BROWSER_ACTIVE"', heartbeatRead);
  assert.ok(claim >= 0 && heartbeatRead > claim && browserActive > heartbeatRead);
  const scheduled = worker.indexOf("async function runScheduledBackgroundSignalScan");
  const skipBlock = worker.indexOf('if (reason !== "BROWSER_ACTIVE")', scheduled);
  assert.ok(skipBlock > scheduled);
  const claimBlock = worker.slice(claim, worker.indexOf('internalUrl.pathname === "/internal/scanner/save"', claim));
  assert.ok(claimBlock.includes("this.withScannerCoordinationLock"),
    "browser heartbeat and cron claim must use the same atomic coordination queue");
});

test("only the browser lease owner can persist the browser scan snapshot", () => {
  const save = worker.indexOf('internalUrl.pathname === "/internal/scanner/save"');
  const leaseCheck = worker.indexOf('payload?.source === "BROWSER"', save);
  assert.ok(save >= 0 && leaseCheck > save);
  assert.ok(worker.includes("BROWSER_SCANNER_LEASE_NOT_OWNED"));
  const publicSave = worker.indexOf('url.pathname === "/api/browser-scan-save"');
  const authGate = worker.indexOf("const authenticated = await hasValidSession");
  assert.ok(publicSave > authGate, "browser snapshot save must stay behind owner authentication");
  assert.ok(worker.includes("sanitizeStoredBackgroundScan(payload)"));
  const saveBlock = worker.slice(save, worker.indexOf('internalUrl.pathname === "/internal/scanner/status"', save));
  assert.ok(saveBlock.includes("this.withScannerCoordinationLock"),
    "saving a browser snapshot must serialize with lease ownership changes");
});

test("browser scanner heartbeats before starting REST scans and publishes compact snapshots", () => {
  assert.ok(scanner.includes("BROWSER_HEARTBEAT_INTERVAL_MS = 30000"));
  assert.ok(scanner.includes('API + "/api/background-scan-heartbeat"'));
  assert.ok(scanner.includes('API + "/api/browser-scan-save"'));
  assert.ok(scanner.includes("browserScanOwner"));
  assert.ok(scanner.includes("publishBrowserScanSnapshot(results, scanStartedAt, lastScanAt)"));
  assert.match(scanner, /if \(scannerMode !== "live" \|\| !browserScanOwner\) return/);
  assert.match(scanner, /if \(scannerMode === "live" && browserScanOwner && modeGeneration === generation\) refresh\(\)/);
  assert.ok(scanner.includes("function getBrowserScannerClientId()"));
  assert.ok(scanner.includes('typeof root.crypto?.randomUUID === "function"'));
  assert.ok(scanner.includes("root.crypto.randomUUID()"),
    "each page instance must have a unique scanner owner ID");
  assert.ok(scanner.includes('source: "BROWSER"'));
  assert.ok(scanner.includes("browserClientId: getBrowserScannerClientId()"));
  assert.ok(scanner.includes("startHistorical()"));
  assert.ok(scanner.includes("stopBrowserScanHeartbeat()"));
});

test("browser snapshot omits raw candles and private option quote fields before upload", () => {
  const start = scanner.indexOf("function compactBrowserSnapshotRow");
  const end = scanner.indexOf("async function publishBrowserScanSnapshot", start);
  assert.ok(start >= 0 && end > start);
  const compact = scanner.slice(start, end);
  assert.doesNotMatch(compact, /candles:/);
  assert.doesNotMatch(compact, /bid:|ask:|ltp:|oi:/);
  assert.match(compact, /strikePrice:/);
  assert.match(compact, /underlyingPlan:/);
});
