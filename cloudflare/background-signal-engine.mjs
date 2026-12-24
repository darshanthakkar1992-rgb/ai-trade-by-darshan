const INDEXES = Object.freeze(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"]);
const TIMEFRAMES = Object.freeze([1, 2, 3, 5, 10, 15, 30, 60, 120, 240]);
const VALID_BIASES = new Set(["BULLISH BIAS", "BEARISH BIAS", "SIDEWAYS / MIXED"]);

function unavailableRow(index, interval, reason) {
  return {
    index, interval, status: "DATA NOT READY", rsi: null, close: null,
    candleCount: null, lastCandleAt: null, candles: [],
    reason: String(reason || "BACKGROUND_SCAN_DATA_UNAVAILABLE").slice(0, 180),
    optionStatus: "OPTIONS NOT READY",
    futuresStatus: "FUTURES DATA NOT READY",
    breadthStatus: "BREADTH NOT READY",
    signalStatus: "WAIT • BACKGROUND DATA NOT READY",
    selectedContract: "--"
  };
}

async function mapLimit(items, limit, mapper) {
  const output = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        output[index] = await mapper(items[index], index);
      } catch (error) {
        output[index] = { error: String(error?.message || error).slice(0, 180) };
      }
    }
  });
  await Promise.all(workers);
  return output;
}

function compactOptionAnalysis(value) {
  if (!value || typeof value !== "object") return null;
  const contract = value.contract && typeof value.contract === "object" ? {
    strikePrice: Number.isFinite(Number(value.contract.strikePrice)) ? Number(value.contract.strikePrice) : null,
    optionType: ["CE", "PE"].includes(value.contract.optionType) ? value.contract.optionType : null,
    expiry: /^\\d{4}-\\d{2}-\\d{2}$/.test(String(value.contract.expiry || "")) ? value.contract.expiry : null
  } : null;
  const plan = value.underlyingPlan && typeof value.underlyingPlan === "object" ? {
    entry: Number.isFinite(Number(value.underlyingPlan.entry)) ? Number(value.underlyingPlan.entry) : null,
    stopLoss: Number.isFinite(Number(value.underlyingPlan.stopLoss)) ? Number(value.underlyingPlan.stopLoss) : null,
    target: Number.isFinite(Number(value.underlyingPlan.target)) ? Number(value.underlyingPlan.target) : null,
    riskPct: Number.isFinite(Number(value.underlyingPlan.riskPct)) ? Number(value.underlyingPlan.riskPct) : null,
    rewardRisk: Number.isFinite(Number(value.underlyingPlan.rewardRisk)) ? Number(value.underlyingPlan.rewardRisk) : null
  } : null;
  return {
    action: String(value.action || "WAIT").slice(0, 40),
    reason: String(value.reason || "").slice(0, 180) || null,
    side: ["BULLISH", "BEARISH"].includes(value.side) ? value.side : null,
    optionType: ["CE", "PE"].includes(value.optionType) ? value.optionType : null,
    validatedAt: typeof value.validatedAt === "string" ? value.validatedAt : null,
    confirmationScore: Number.isFinite(Number(value.confirmationScore)) ? Number(value.confirmationScore) : null,
    contract,
    underlyingPlan: plan
  };
}

function compactRow(row) {
  return {
    index: row.index,
    interval: row.interval,
    status: String(row.status || "DATA NOT READY").slice(0, 80),
    rsi: Number.isFinite(Number(row.rsi)) ? Number(row.rsi) : null,
    close: Number.isFinite(Number(row.close)) ? Number(row.close) : null,
    candleCount: Number.isFinite(Number(row.candleCount)) ? Number(row.candleCount) : null,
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
    optionAnalysis: compactOptionAnalysis(row.optionAnalysis)
  };
}

/**
 * Run the same six-index technical, options, futures and breadth validators
 * used by the browser scanner. The caller supplies an authenticated internal
 * fetch hook; only compact, private signal summaries leave this module.
 */
export async function runBackgroundSignalScan({ scanner, concurrency = 3 } = {}) {
  const startedAt = Date.now();
  if (!scanner ||
      typeof scanner.fetchOne !== "function" ||
      typeof scanner.fetchOptionStatus !== "function" ||
      typeof scanner.fetchFutureConfirmation !== "function" ||
      typeof scanner.fetchBreadth !== "function" ||
      typeof scanner.applyCandidateAnalysis !== "function" ||
      typeof scanner.isFreshSignalCandidate !== "function") {
    throw new Error("BACKGROUND_SCANNER_DEPENDENCIES_NOT_READY");
  }

  const tasks = INDEXES.flatMap(index => TIMEFRAMES.map(interval => ({ index, interval })));
  const fetched = await mapLimit(tasks, concurrency, async task => {
    const row = await scanner.fetchOne(task.index, task.interval, { historical: false });
    if (!row || row.index !== task.index || Number(row.interval) !== task.interval) {
      return unavailableRow(task.index, task.interval, "CANDLE_RESPONSE_IDENTITY_MISMATCH");
    }
    return row;
  });

  const rowByKey = new Map();
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const row = fetched[i] && !fetched[i].error
      ? fetched[i]
      : unavailableRow(task.index, task.interval, fetched[i]?.error || "CANDLE_REQUEST_FAILED");
    rowByKey.set(task.index + "|" + task.interval, row);
  }
  const rows = tasks.map(task => rowByKey.get(task.index + "|" + task.interval));

  const optionMap = new Map();
  const futuresMap = new Map();
  const breadthMap = new Map();

  await mapLimit(INDEXES, Math.min(3, INDEXES.length), async index => {
    const fiveMinute = rowByKey.get(index + "|5");
    const expectedSpot = Number(fiveMinute?.close);
    if (!Number.isFinite(expectedSpot) || expectedSpot <= 0 ||
        !VALID_BIASES.has(fiveMinute?.status)) {
      optionMap.set(index, { status: "OPTIONS NOT READY • FRESH 5M SPOT REQUIRED", chains: [] });
      futuresMap.set(index, { status: "FUTURES DATA NOT READY • FRESH 5M SPOT REQUIRED" });
      breadthMap.set(index, { valid: false, status: "BREADTH NOT READY", reason: "FRESH_5M_SPOT_REQUIRED" });
      return;
    }

    const [options, futures, breadth] = await Promise.all([
      scanner.fetchOptionStatus(index, expectedSpot).catch(error => ({
        status: "OPTIONS NOT READY • " + String(error?.message || error).slice(0, 90), chains: []
      })),
      scanner.fetchFutureConfirmation(index, expectedSpot).catch(error => ({
        status: "FUTURES DATA NOT READY • " + String(error?.message || error).slice(0, 90)
      })),
      scanner.fetchBreadth(index).catch(error => ({
        valid: false, status: "BREADTH NOT READY",
        reason: String(error?.message || error).slice(0, 120)
      }))
    ]);
    optionMap.set(index, options || { status: "OPTIONS NOT READY", chains: [] });
    futuresMap.set(index, futures || { status: "FUTURES DATA NOT READY" });
    breadthMap.set(index, breadth || { valid: false, status: "BREADTH NOT READY" });
  });

  // Validate only after options, futures and breadth have arrived so their
  // freshness clocks are measured at the actual signal decision point.
  const validatedAt = Date.now();
  for (const row of rows) {
    try {
      scanner.applyCandidateAnalysis(row, rows, optionMap, futuresMap, breadthMap, validatedAt);
    } catch (error) {
      row.signalStatus = "WAIT • VALIDATION ERROR";
      row.selectedContract = "--";
      row.optionAnalysis = {
        action: "WAIT",
        reason: String(error?.message || error).slice(0, 160)
      };
    }
  }

  const freshSignals = rows.filter(row => scanner.isFreshSignalCandidate(row, validatedAt));
  const safeRows = rows.map(compactRow);
  const safeSignals = freshSignals.map(compactRow);
  const validTechnicalRows = rows.filter(row => VALID_BIASES.has(row.status)).length;
  const weightedBreadthReady = INDEXES.filter(index => {
    const row = rowByKey.get(index + "|5");
    return row?.breadthValid === true && row?.breadthMode === "WEIGHTED_CONSTITUENT";
  }).length;

  return {
    schemaVersion: 1,
    ok: true,
    status: "COMPLETED",
    startedAt: new Date(startedAt).toISOString(),
    generatedAt: new Date(validatedAt).toISOString(),
    signalTtlMs: 120000,
    indexCount: INDEXES.length,
    timeframeCount: TIMEFRAMES.length,
    rowCount: safeRows.length,
    validTechnicalRows,
    weightedBreadthReady,
    signalCount: safeSignals.length,
    summary: {
      buyCe: safeSignals.filter(row => row.signalStatus === "BUY CE").length,
      buyPe: safeSignals.filter(row => row.signalStatus === "BUY PE").length,
      waiting: safeRows.filter(row => String(row.signalStatus).startsWith("WAIT")).length,
      dataNotReady: safeRows.filter(row => row.status === "DATA NOT READY").length
    },
    signals: safeSignals,
    rows: safeRows
  };
}
