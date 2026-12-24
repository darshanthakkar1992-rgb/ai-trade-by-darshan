const ENDPOINT = process.env.ASSISTANT_HEALTH_URL ||
  "https://ai-trade-by-darshan-server.darshanthakkar1992.workers.dev/api/assistant/health";
const INDEXES = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"];

function fail(message) {
  throw new Error("ASSISTANT_READINESS_SMOKE_FAILED: " + message);
}

function exactKeys(value, expected, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(label + " is not an object");
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    fail(label + " has an unexpected response shape");
  }
}

function countMatches(rows, predicate) {
  return rows.filter(predicate).length;
}

async function main() {
  const response = await fetch(ENDPOINT, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
    cache: "no-store"
  });
  if (!response.ok) fail("HTTP " + response.status);
  const health = await response.json();

  exactKeys(health, [
    "application", "serviceStatus", "backgroundCollector", "upstreamConnection",
    "feedActivity", "backgroundScan", "signalEngine",
    "assistantMarketDataAccess", "brokerOrders"
  ], "health");

  const scan = health.backgroundScan;
  exactKeys(scan, [
    "status", "generatedAt", "attemptedAt", "ageSeconds",
    "fiveMinuteReady", "optionsReady", "futuresVwapReady",
    "weightedBreadthReady", "indexes"
  ], "backgroundScan");

  if (health.application !== "AI TRADE BY DARSHAN" ||
      health.assistantMarketDataAccess !== "DISABLED" ||
      health.brokerOrders !== "DISABLED") {
    fail("operational identity or access boundary mismatch");
  }
  if (!["RUNNING", "COMPLETED", "FAILED", "SKIPPED", "UNKNOWN"].includes(scan.status)) {
    fail("invalid scan status");
  }
  if (!Array.isArray(scan.indexes) || scan.indexes.length !== INDEXES.length) {
    fail("six-index row count mismatch");
  }

  const expectedIndexSet = new Set(INDEXES);
  const seen = new Set();
  const fiveMinuteStates = new Set(["READY", "RATE_LIMITED", "STALE", "NOT_READY", "NOT_AVAILABLE"]);
  const optionStates = new Set(["TWO_EXPIRIES_READY", "RATE_LIMITED", "SINGLE_EXPIRY", "NOT_READY", "NOT_AVAILABLE"]);
  const futuresStates = new Set(["READY", "RATE_LIMITED", "STALE", "NOT_READY", "NOT_AVAILABLE"]);
  const breadthStates = new Set(["WEIGHTED_READY", "UNWEIGHTED_ONLY", "RATE_LIMITED", "NOT_READY", "NOT_AVAILABLE"]);

  for (const row of scan.indexes) {
    exactKeys(row, [
      "index", "fiveMinuteStatus", "fiveMinuteReason", "optionsStatus",
      "futuresStatus", "breadthStatus", "weightedBreadthReady",
      "optionsReady", "futuresVwapReady"
    ], "index row");
    if (!expectedIndexSet.has(row.index) || seen.has(row.index)) fail("unexpected or duplicate index");
    seen.add(row.index);
    if (!fiveMinuteStates.has(row.fiveMinuteStatus) ||
        !optionStates.has(row.optionsStatus) ||
        !futuresStates.has(row.futuresStatus) ||
        !breadthStates.has(row.breadthStatus)) {
      fail("invalid readiness state for " + row.index);
    }
    if (row.fiveMinuteReason !== null &&
        (typeof row.fiveMinuteReason !== "string" || row.fiveMinuteReason.length > 180)) {
      fail("invalid five-minute failure reason for " + row.index);
    }
    if ([row.weightedBreadthReady, row.optionsReady, row.futuresVwapReady]
      .some(value => typeof value !== "boolean")) {
      fail("invalid readiness flag for " + row.index);
    }
    const reason = row.fiveMinuteReason || "";
    if (/(?:NSE|BSE)_(?:INDEX|EQ|FO)\|/i.test(reason) ||
        /\bBearer\s+[A-Za-z0-9._-]+/i.test(reason) ||
        /\b(access[_ -]?token|authorization|password)\s*[:=]/i.test(reason)) {
      fail("sensitive diagnostic content was not redacted for " + row.index);
    }
  }

  const totals = {
    fiveMinuteReady: countMatches(scan.indexes, row => row.fiveMinuteStatus === "READY"),
    optionsReady: countMatches(scan.indexes, row => row.optionsReady),
    futuresVwapReady: countMatches(scan.indexes, row => row.futuresVwapReady),
    weightedBreadthReady: countMatches(scan.indexes, row => row.weightedBreadthReady)
  };
  for (const [key, expected] of Object.entries(totals)) {
    if (scan[key] !== expected) fail("aggregate count mismatch for " + key);
    if (!Number.isInteger(scan[key]) || scan[key] < 0 || scan[key] > INDEXES.length) {
      fail("invalid aggregate count for " + key);
    }
  }

  for (const key of ["generatedAt", "attemptedAt"]) {
    if (scan[key] !== null &&
        (typeof scan[key] !== "string" || !Number.isFinite(Date.parse(scan[key])))) {
      fail("invalid timestamp " + key);
    }
  }
  if (scan.ageSeconds !== null &&
      (!Number.isInteger(scan.ageSeconds) || scan.ageSeconds < 0 || scan.ageSeconds > 86400)) {
    fail("invalid snapshot age");
  }

  const serialized = JSON.stringify(health);
  for (const forbidden of [
    "lastPrice", "close", "candles", "optionChain", "selectedContract",
    "signalStatus", "directionalBias", "paperPosition", "accessToken"
  ]) {
    if (serialized.includes('"' + forbidden + '"')) {
      fail("sensitive field present: " + forbidden);
    }
  }

  console.log(
    "ASSISTANT READINESS SMOKE: PASS" +
    " • scan=" + scan.status +
    " • age=" + (scan.ageSeconds === null ? "unknown" : scan.ageSeconds + "s") +
    " • 5m=" + totals.fiveMinuteReady + "/6" +
    " • options=" + totals.optionsReady + "/6" +
    " • futures=" + totals.futuresVwapReady + "/6" +
    " • weighted breadth=" + totals.weightedBreadthReady + "/6"
  );

  const blockers = scan.indexes.map(row => {
    const reason = row.fiveMinuteReason ? " • " + row.fiveMinuteReason : "";
    return row.index +
      " • 5m=" + row.fiveMinuteStatus + reason +
      " • options=" + row.optionsStatus +
      " • futures=" + row.futuresStatus +
      " • breadth=" + row.breadthStatus;
  });
  console.log("SIX-INDEX FEED DIAGNOSTICS: " + blockers.join(" || "));
}

main().catch(error => {
  console.error(String(error?.message || error));
  process.exitCode = 1;
});
