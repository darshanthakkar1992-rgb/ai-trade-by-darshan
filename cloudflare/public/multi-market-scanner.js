"use strict";

(function (root) {
  const INDEXES = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"];
  const TIMEFRAMES = [1, 2, 3, 5, 10, 15, 30, 60, 120, 240];
  const API = "https://ai-trade-by-darshan-server.darshanthakkar1992.workers.dev";
  const REFRESH_MS = 2 * 60 * 1000;
  const SIGNAL_VALIDATION_MAX_AGE_MS = 120000;
  // Secondary scans stay bounded. Launch all six primary 5-minute Worker jobs
  // together; the Worker independently paces every Upstox REST request and
  // enforces its 429 circuit breaker, so this does not bypass broker limits.
  const CONCURRENCY = 3;
  const PRIMARY_CONCURRENCY = INDEXES.length;

  // Prevent one slow broker/Worker request from freezing the entire 60-feed scan.
  async function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const fetchImpl = typeof root.__AI_TRADE_SERVER_API_FETCH === "function"
        ? root.__AI_TRADE_SERVER_API_FETCH : fetch;
      return await fetchImpl(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }
  let timer = null;
  let historicalTimer = null;
  let browserHeartbeatTimer = null;
  let browserHeartbeatInFlight = false;
  let browserSnapshotSaveInFlight = false;
  let browserScanOwner = false;
  const BROWSER_HEARTBEAT_INTERVAL_MS = 30000;
  // A new page instance gets a new owner ID so duplicated tabs cannot inherit
  // the same sessionStorage identity and both poll the market simultaneously.
  // Create it lazily from the browser heartbeat handler: this module is also
  // loaded by the Worker, where global-scope random generation is forbidden.
  let browserScannerClientId = null;
  function getBrowserScannerClientId() {
    if (!browserScannerClientId) {
      browserScannerClientId = typeof root.crypto?.randomUUID === "function"
        ? root.crypto.randomUUID()
        : "browser-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 14);
    }
    return browserScannerClientId;
  }
  let running = false;
  let scannerMode = "idle";
  let modeGeneration = 0;
  let historicalRefreshPending = false;
  let lastResults = [];
  let lastScanAt = null;
  let lastRenderedResults = null;
  let lastRenderedAt = null;
  let lastRenderedStage = "LAST SCAN";
  let lastDomRenderAt = 0;
  let renderTimer = null;
  let lastCompleteLiveResults = [];
  let lastCompleteLiveScanAt = null;
  let rateLimitCooldownUntil = 0;
  let overviewWarmPromise = null;
  let overviewWarmResults = null;
  let overviewWarmAt = 0;
  const OVERVIEW_WARM_REUSE_MS = 45000;

  async function sendBrowserScanHeartbeat() {
    if (scannerMode !== "live" || browserHeartbeatInFlight) return;
    browserHeartbeatInFlight = true;
    try {
      const response = await fetchWithTimeout(API + "/api/background-scan-heartbeat", {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId: getBrowserScannerClientId() })
      }, 8000);
      if (!response.ok) throw new Error("BROWSER_SCAN_HEARTBEAT_HTTP_" + response.status);
      const payload = await response.json().catch(() => ({}));
      const wasOwner = browserScanOwner;
      browserScanOwner = payload?.scannerOwner === true;
      if (!browserScanOwner) {
        if (timer) clearTimeout(timer);
        timer = null;
        const statusNode = root.document?.getElementById("multiIndexScanStatus");
        if (statusNode) statusNode.textContent = "LIVE SCANNER ACTIVE ON ANOTHER DEVICE • SHARED SIGNALS";
      } else if (!wasOwner && scannerMode === "live" && !running && !timer) {
        refresh();
      }
    } catch (_) {
      // If the browser is offline, the lease expires and the scheduled
      // Worker scanner or another signed-in device can take over.
      if (browserScanOwner) {
        browserScanOwner = false;
        if (timer) clearTimeout(timer);
        timer = null;
      }
    } finally {
      browserHeartbeatInFlight = false;
    }
  }
  function startBrowserScanHeartbeat() {
    if (browserHeartbeatTimer) return;
    void sendBrowserScanHeartbeat();
    browserHeartbeatTimer = setInterval(sendBrowserScanHeartbeat, BROWSER_HEARTBEAT_INTERVAL_MS);
  }

  function stopBrowserScanHeartbeat() {
    if (browserHeartbeatTimer) clearInterval(browserHeartbeatTimer);
    browserHeartbeatTimer = null;
    browserHeartbeatInFlight = false;
    browserScanOwner = false;
  }

  function compactBrowserSnapshotRow(row) {
    const analysis = row.optionAnalysis && typeof row.optionAnalysis === "object"
      ? row.optionAnalysis : null;
    const contract = analysis?.contract && typeof analysis.contract === "object" ? {
      strikePrice: typeof analysis.contract.strikePrice === "number" && Number.isFinite(analysis.contract.strikePrice)
        ? analysis.contract.strikePrice : null,
      optionType: ["CE", "PE"].includes(analysis.contract.optionType)
        ? analysis.contract.optionType : null,
      expiry: /^\d{4}-\d{2}-\d{2}$/.test(String(analysis.contract.expiry || ""))
        ? String(analysis.contract.expiry) : null
    } : null;
    const plan = analysis?.underlyingPlan && typeof analysis.underlyingPlan === "object" ? {
      entry: typeof analysis.underlyingPlan.entry === "number" && Number.isFinite(analysis.underlyingPlan.entry) ? analysis.underlyingPlan.entry : null,
      stopLoss: typeof analysis.underlyingPlan.stopLoss === "number" && Number.isFinite(analysis.underlyingPlan.stopLoss) ? analysis.underlyingPlan.stopLoss : null,
      target: typeof analysis.underlyingPlan.target === "number" && Number.isFinite(analysis.underlyingPlan.target) ? analysis.underlyingPlan.target : null,
      riskPct: typeof analysis.underlyingPlan.riskPct === "number" && Number.isFinite(analysis.underlyingPlan.riskPct) ? analysis.underlyingPlan.riskPct : null,
      rewardRisk: typeof analysis.underlyingPlan.rewardRisk === "number" && Number.isFinite(analysis.underlyingPlan.rewardRisk) ? analysis.underlyingPlan.rewardRisk : null
    } : null;
    return {
      index: row.index,
      interval: Number(row.interval),
      status: String(row.status || "DATA NOT READY").slice(0, 80),
      rsi: typeof row.rsi === "number" && Number.isFinite(row.rsi) ? row.rsi : null,
      close: typeof row.close === "number" && Number.isFinite(row.close) ? row.close : null,
      candleCount: typeof row.candleCount === "number" && Number.isFinite(row.candleCount) ? row.candleCount : null,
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
        confirmationScore: typeof analysis.confirmationScore === "number" && Number.isFinite(analysis.confirmationScore)
          ? analysis.confirmationScore : null,
        contract,
        underlyingPlan: plan
      } : null
    };
  }

  async function publishBrowserScanSnapshot(rows, startedAt, generatedAt) {
    if (scannerMode !== "live" || !browserScanOwner || browserSnapshotSaveInFlight ||
        !Array.isArray(rows) || rows.length !== INDEXES.length * TIMEFRAMES.length) return;
    browserSnapshotSaveInFlight = true;
    try {
      const compactRows = rows.map(compactBrowserSnapshotRow);
      const signals = compactRows.filter(row =>
        ["BUY CE", "BUY PE"].includes(row.signalStatus) &&
        row.optionAnalysis?.action === "PRELIMINARY_CANDIDATE" &&
        Boolean(row.optionAnalysis.validatedAt)
      );
      const snapshot = {
        source: "BROWSER",
        browserClientId: getBrowserScannerClientId(),
        schemaVersion: 1,
        ok: true,
        status: "COMPLETED",
        startedAt: startedAt.toISOString(),
        generatedAt: generatedAt.toISOString(),
        signalTtlMs: 120000,
        indexCount: INDEXES.length,
        timeframeCount: TIMEFRAMES.length,
        rowCount: compactRows.length,
        validTechnicalRows: compactRows.filter(row =>
          ["BULLISH BIAS", "BEARISH BIAS", "SIDEWAYS / MIXED"].includes(row.status)
        ).length,
        weightedBreadthReady: INDEXES.filter(index => {
          const row = compactRows.find(item => item.index === index && item.interval === 5);
          return row?.breadthValid === true && row?.breadthMode === "WEIGHTED_CONSTITUENT";
        }).length,
        signalCount: signals.length,
        summary: {
          buyCe: signals.filter(row => row.signalStatus === "BUY CE").length,
          buyPe: signals.filter(row => row.signalStatus === "BUY PE").length,
          waiting: compactRows.filter(row => String(row.signalStatus).startsWith("WAIT")).length,
          dataNotReady: compactRows.filter(row => row.status === "DATA NOT READY").length
        },
        signals,
        rows: compactRows
      };
      const response = await fetchWithTimeout(API + "/api/browser-scan-save", {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(snapshot)
      }, 15000);
      if (!response.ok) throw new Error("BROWSER_SCAN_SAVE_HTTP_" + response.status);
    } catch (_) {
      // A failed browser snapshot save must not alter local signal validation.
      // The scheduled scanner resumes if the browser heartbeat expires.
    } finally {
      browserSnapshotSaveInFlight = false;
    }
  }

  // Keep scans serialized with a shorter 2-minute quiet period after completion.
  // Upstox 429 cooldowns still override this schedule; never overlap full scans.
  function scheduleLiveRefresh(generation, delayMs = REFRESH_MS) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (scannerMode === "live" && browserScanOwner && modeGeneration === generation) refresh();
    }, Math.max(1000, delayMs));
  }

  const IST_CANDLE_FORMATTER = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  });
  const IST_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
  });
  const SESSION_SNAPSHOT_KEY = "ai-trade-by-darshan-scanner-snapshot-v1";
  const SESSION_SNAPSHOT_MAX_AGE_MS = 8 * 60 * 60 * 1000;
  let restoredSnapshotPending = false;

  // Keep only the last completed scan's display-safe fields in this tab's
  // sessionStorage. A browser-discarded/reloaded tab can restore the last
  // snapshot immediately, while every signal is forced back to WAIT until
  // fresh market data has been revalidated.
  function persistLastCompleteLiveSnapshot(rows, scannedAt) {
    try {
      if (!root.sessionStorage || !Array.isArray(rows) || rows.length !== 60 ||
          !(scannedAt instanceof Date) || !Number.isFinite(scannedAt.getTime())) return;
      const safeRows = rows.map(item => ({
        index: item.index,
        interval: item.interval,
        status: item.status,
        rsi: item.rsi != null && Number.isFinite(Number(item.rsi)) ? Number(item.rsi) : null,
        close: item.close != null && Number.isFinite(Number(item.close)) ? Number(item.close) : null,
        candleCount: item.candleCount != null && Number.isFinite(Number(item.candleCount)) ? Number(item.candleCount) : null,
        lastCandleAt: typeof item.lastCandleAt === "string" ? item.lastCandleAt : null,
        excludedSessionCandles: Number.isFinite(Number(item.excludedSessionCandles))
          ? Number(item.excludedSessionCandles) : 0,
        reason: typeof item.reason === "string" ? item.reason : null,
        optionStatus: typeof item.optionStatus === "string" ? item.optionStatus : "--",
        futuresStatus: typeof item.futuresStatus === "string" ? item.futuresStatus : "--",
        futuresDataReceived: item.futuresDataReceived === true,
        breadthStatus: typeof item.breadthStatus === "string" ? item.breadthStatus : "--",
        breadthValid: typeof item.breadthValid === "boolean" ? item.breadthValid : null,
        breadthMode: typeof item.breadthMode === "string" ? item.breadthMode : null,
        breadthSignalGrade: item.breadthSignalGrade === true,
        signalStatus: "WAIT • REVALIDATING AFTER TAB RELOAD",
        selectedContract: "--"
      }));
      root.sessionStorage.setItem(SESSION_SNAPSHOT_KEY, JSON.stringify({
        version: 2, scannedAt: scannedAt.toISOString(), results: safeRows
      }));
    } catch (_) {
      // Storage can be unavailable in private/restricted browsing contexts.
    }
  }

  function restoreLastCompleteLiveSnapshot() {
    try {
      const raw = root.sessionStorage?.getItem(SESSION_SNAPSHOT_KEY);
      if (!raw) return false;
      const saved = JSON.parse(raw);
      const scannedAt = new Date(saved?.scannedAt);
      const age = Date.now() - scannedAt.getTime();
      if (saved?.version !== 2 || !Number.isFinite(scannedAt.getTime()) ||
          age < -30000 || age > SESSION_SNAPSHOT_MAX_AGE_MS ||
          IST_DATE_FORMATTER.format(scannedAt) !== IST_DATE_FORMATTER.format(new Date()) ||
          !Array.isArray(saved.results) || saved.results.length !== 60) return false;
      const allowedIndexes = new Set(INDEXES);
      const allowedFrames = new Set(TIMEFRAMES);
      const seen = new Set();
      const restored = [];
      for (const row of saved.results) {
        const interval = Number(row?.interval);
        if (!allowedIndexes.has(row?.index) || !allowedFrames.has(interval)) return false;
        const key = row.index + "|" + interval;
        if (seen.has(key)) return false;
        seen.add(key);
        restored.push({
          index: row.index, interval,
          status: typeof row.status === "string" ? row.status : "DATA NOT READY",
          rsi: row.rsi != null && Number.isFinite(Number(row.rsi)) ? Number(row.rsi) : null,
          close: row.close != null && Number.isFinite(Number(row.close)) ? Number(row.close) : null,
          candleCount: row.candleCount != null && Number.isFinite(Number(row.candleCount)) ? Number(row.candleCount) : null,
          lastCandleAt: typeof row.lastCandleAt === "string" ? row.lastCandleAt : null,
          excludedSessionCandles: Number.isFinite(Number(row.excludedSessionCandles))
            ? Number(row.excludedSessionCandles) : 0,
          reason: typeof row.reason === "string" ? row.reason : null,
          optionStatus: typeof row.optionStatus === "string" ? row.optionStatus : "--",
          futuresStatus: typeof row.futuresStatus === "string" ? row.futuresStatus : "--",
          futuresDataReceived: row.futuresDataReceived === true,
          breadthStatus: typeof row.breadthStatus === "string" ? row.breadthStatus : "--",
          breadthValid: typeof row.breadthValid === "boolean" ? row.breadthValid : null,
          breadthMode: typeof row.breadthMode === "string" ? row.breadthMode : null,
          breadthSignalGrade: row.breadthSignalGrade === true,
          signalStatus: "WAIT • REVALIDATING AFTER TAB RELOAD",
          selectedContract: "--"
        });
      }
      if (seen.size !== 60) return false;
      lastCompleteLiveResults = restored;
      lastCompleteLiveScanAt = scannedAt;
      lastResults = restored;
      lastScanAt = scannedAt;
      restoredSnapshotPending = true;
      return true;
    } catch (_) {
      return false;
    }
  }

  restoreLastCompleteLiveSnapshot();

  function isRegularCashSessionCandle(timestamp, interval) {
    const start = Date.parse(timestamp || "");
    const minutes = Number(interval);
    if (!Number.isFinite(start) || !Number.isFinite(minutes) || minutes <= 0) return false;
    const end = start + minutes * 60000;
    const parts = time => Object.fromEntries(IST_CANDLE_FORMATTER.formatToParts(new Date(time)).map(p => [p.type, p.value]));
    const from = parts(start);
    const to = parts(end - 1);
    if (!["Mon", "Tue", "Wed", "Thu", "Fri"].includes(from.weekday) || from.weekday !== to.weekday) return false;
    const fromMinute = Number(from.hour) * 60 + Number(from.minute);
    const toMinute = Number(to.hour) * 60 + Number(to.minute);
    return fromMinute >= 555 && toMinute < 930;
  }

  function biasFromCandles(rawCandles, interval, options = {}) {
    const historical = options.historical === true;
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const validBars = (Array.isArray(rawCandles) ? rawCandles : []).map(row => ({
      timestamp: row[0], open: Number(row[1]), high: Number(row[2]),
      low: Number(row[3]), close: Number(row[4]), volume: Number(row[5]) || 0
    })).filter(bar => {
      const time = Date.parse(bar.timestamp);
      return Number.isFinite(time) &&
        [bar.open, bar.high, bar.low, bar.close].every(value => Number.isFinite(value) && value > 0) &&
        bar.high >= Math.max(bar.open, bar.close) &&
        bar.low <= Math.min(bar.open, bar.close) && bar.high >= bar.low;
    });
    const completedBars = validBars.filter(bar => Date.parse(bar.timestamp) + Number(interval) * 60000 <= now);
    // Upstox candle timestamps identify the start time. Index spot candles
    // must fit entirely inside the regular 09:15–15:30 IST cash session.
    const bars = completedBars.filter(bar => isRegularCashSessionCandle(bar.timestamp, interval));
    const excludedSessionCandles = completedBars.length - bars.length;
    // Before the first 60m/120m/240m candle of the current session is complete,
    // yesterday's last candle is expected; label it as waiting, not stale.
    const intervalMinutes = Number(interval);
    if (!historical && [60, 120, 240].includes(intervalMinutes)) {
      const today = IST_DATE_FORMATTER.format(new Date(now));
      const nowParts = Object.fromEntries(
        IST_CANDLE_FORMATTER.formatToParts(new Date(now)).map(part => [part.type, part.value])
      );
      const minuteOfDay = Number(nowParts.hour) * 60 + Number(nowParts.minute);
      const isWeekday = ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(nowParts.weekday);
      const sessionStart = Date.parse(today + "T09:15:00+05:30");
      const sessionEnd = Date.parse(today + "T15:30:00+05:30");
      const firstCandleClose = sessionStart + intervalMinutes * 60000;
      const hasCompletedToday = bars.some(bar =>
        IST_DATE_FORMATTER.format(new Date(Date.parse(bar.timestamp))) === today
      );
      if (isWeekday && minuteOfDay >= 555 && now < sessionEnd &&
          now < firstCandleClose && !hasCompletedToday) {
        const latest = bars[bars.length - 1];
        const closeLabel = new Date(firstCandleClose).toLocaleTimeString("en-IN", {
          timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit"
        });
        return {
          bias: "WAITING FOR FIRST COMPLETED CANDLE",
          rsi: null, close: null, count: bars.length,
          lastCandleAt: latest?.timestamp || null,
          excludedSessionCandles,
          reason: "FIRST_" + intervalMinutes + "M_CANDLE_COMPLETES_AT_" + closeLabel + "_IST",
          candles: bars
        };
      }
    }

    // A 240m candle is available only once per cash session. Fifty completed
    // bars satisfy the longest indicator warm-up (EMA50); shorter frames keep
    // the existing 60-bar history requirement.
    const minimumCompletedBars = intervalMinutes === 240 ? 50 : 60;
    if (bars.length < minimumCompletedBars) return {
      bias: "DATA NOT READY", rsi: null, close: null, count: bars.length, excludedSessionCandles,
      reason: "INSUFFICIENT_COMPLETED_CASH_CANDLES • " + bars.length + "/" + minimumCompletedBars,
      candles: bars
    };
    const latestBarTime = Date.parse(bars[bars.length - 1].timestamp);
    const lastCandleAt = new Date(latestBarTime).toISOString();
    // Upstox timestamps identify the candle's start. Freshness must be measured
    // from its close, otherwise a completed 1m candle loses a full minute of
    // its permitted freshness window and is incorrectly marked STALE.
    const latestBarCloseTime = latestBarTime + intervalMinutes * 60000;
    const ageMs = now - latestBarCloseTime;
    const maxAgeDays = Number.isFinite(options.maxAgeDays)
      ? options.maxAgeDays : Number(interval) <= 5 ? 7 : Number(interval) <= 15 ? 14 : 89;
    if (!Number.isFinite(latestBarTime) || ageMs < -30000) {
      return { bias: historical ? "HISTORICAL DATA INVALID" : "STALE DATA", rsi: null, close: bars[bars.length - 1].close, count: bars.length, lastCandleAt, excludedSessionCandles, reason: "LATEST_COMPLETED_CANDLE_TIMESTAMP_INVALID_OR_FUTURE", candles: bars };
    }
    if (historical) {
      if (ageMs > maxAgeDays * 86400000) {
        return { bias: "HISTORICAL DATA TOO OLD", rsi: null, close: bars[bars.length - 1].close, count: bars.length, lastCandleAt, excludedSessionCandles, reason: "HISTORICAL_CANDLE_OLDER_THAN_ALLOWED_WINDOW", candles: [] };
      }
    } else {
      const maxAgeMs = Math.max(2, Number(interval) * 2) * 60000;
      if (ageMs > maxAgeMs) {
        return { bias: "STALE DATA", rsi: null, close: bars[bars.length - 1].close, count: bars.length, lastCandleAt, excludedSessionCandles, reason: "LATEST_COMPLETED_CANDLE_EXCEEDS_FRESHNESS_LIMIT", candles: bars };
      }
    }
    const closes = bars.map(bar => bar.close);
    const e20 = root.MarketMath?.ema(closes, 20);
    const e50 = root.MarketMath?.ema(closes, 50);
    const rsi = root.MarketMath?.rsi(closes, 14);
    const macd = root.MarketMath?.macd(closes);
    const adx = root.MarketMath?.adx(bars, 14);
    const missingIndicators = [
      !Number.isFinite(e20) ? "EMA20" : null,
      !Number.isFinite(e50) ? "EMA50" : null,
      !Number.isFinite(rsi) ? "RSI14" : null,
      !Number.isFinite(adx) ? "ADX14" : null,
      !macd || !Number.isFinite(macd.hist) ? "MACD" : null
    ].filter(Boolean);
    if (missingIndicators.length) {
      return { bias: "DATA NOT READY", rsi: null, close: closes.at(-1), count: bars.length, lastCandleAt, excludedSessionCandles,
        reason: "INDICATOR_WARMUP_NOT_READY • " + missingIndicators.join(", "), candles: bars };
    }
    const close = closes.at(-1);
    const biasDiagnostics = {
      closeAboveEma20: close > e20,
      closeBelowEma20: close < e20,
      ema20AboveEma50: e20 > e50,
      ema20BelowEma50: e20 < e50,
      rsiBullish: rsi >= 52,
      rsiBearish: rsi <= 48,
      macdBullish: macd.hist > 0,
      macdBearish: macd.hist < 0,
      adxTrend: adx >= 15,
      ema20: Number(e20.toFixed(2)),
      ema50: Number(e50.toFixed(2)),
      macdHistogram: Number(macd.hist.toFixed(4)),
      adx: Number(adx.toFixed(1))
    };
    const bullish = biasDiagnostics.closeAboveEma20 && biasDiagnostics.ema20AboveEma50 &&
      biasDiagnostics.rsiBullish && biasDiagnostics.macdBullish && biasDiagnostics.adxTrend;
    const bearish = biasDiagnostics.closeBelowEma20 && biasDiagnostics.ema20BelowEma50 &&
      biasDiagnostics.rsiBearish && biasDiagnostics.macdBearish && biasDiagnostics.adxTrend;
    return {
      bias: bullish ? "BULLISH BIAS" : bearish ? "BEARISH BIAS" : "SIDEWAYS / MIXED",
      rsi: Number(rsi.toFixed(1)), close, count: bars.length, lastCandleAt,
      biasDiagnostics, excludedSessionCandles, candles: bars, reason: null
    };
  }

  function isUpstoxRateLimited(payload, response) {
    if (response?.status === 429 || payload?.rateLimited === true ||
        Number(payload?.upstreamStatus) === 429 ||
        Number(payload?.historicalStatus) === 429 || Number(payload?.intradayStatus) === 429) return true;
    const detail = [payload?.error, payload?.message, payload?.historicalError, payload?.intradayError,
      typeof payload?.details === "string" ? payload.details : ""]
      .filter(Boolean).join(" ").toUpperCase();
    return detail.includes("UPSTOX_RATE_LIMITED") ||
      detail.includes("UDAPI10005") || detail.includes("TOO MANY REQUEST") ||
      detail.includes("HTTP_429") || detail.includes("HTTP 429");
  }

  function rateLimitRetrySeconds(result) {
    const value = Number(result?.retryAfterSeconds);
    return Number.isFinite(value) && value > 0
      ? Math.max(60, Math.min(1800, value)) : 1800;
  }

  function applyRateLimitPause(results, historical = false, retryHint = null) {
    const trigger = results.find(item => item?.rateLimited) || retryHint;
    const seconds = rateLimitRetrySeconds(trigger);
    rateLimitCooldownUntil = Math.max(rateLimitCooldownUntil, Date.now() + seconds * 1000);
    for (const item of results) {
      item.optionStatus = historical ? "NOT QUERIED • RATE LIMITED" : "PAUSED • UPSTOX RATE LIMIT";
      item.futuresStatus = historical ? "NOT QUERIED • RATE LIMITED" : "PAUSED • UPSTOX RATE LIMIT";
      item.breadthStatus = historical ? "NOT QUERIED • RATE LIMITED" : "NOT QUERIED • UPSTOX RATE LIMIT";
      item.signalStatus = historical
        ? "HISTORICAL ONLY • RATE LIMITED"
        : "WAIT • UPSTOX RATE LIMIT";
      item.selectedContract = "--";
    }
    return new Date(rateLimitCooldownUntil);
  }

  function formatCandleFailure(payload, response) {
    const code = payload?.error || "FEED_UNAVAILABLE";
    const parts = [];
    if (response?.status) parts.push("HTTP " + response.status);
    parts.push(code);
    if (code === "INDEX_CANDLE_UPSTREAM_FAILED") {
      if (payload?.historicalStatus != null) parts.push("HIST " + payload.historicalStatus);
      if (payload?.intradayStatus != null) parts.push("INTRADAY " + payload.intradayStatus);
      if (payload?.historicalError) parts.push("H: " + payload.historicalError);
      if (payload?.intradayError) parts.push("I: " + payload.intradayError);
    } else if (payload?.details) {
      parts.push(String(payload.details));
    }
    return parts.join(" • ").replace(/\s+/g, " ").slice(0, 180);
  }

  async function fetchOne(index, interval, options = {}) {
    const query = new URLSearchParams({ index, interval: String(interval) });
    const response = await fetchWithTimeout(API + "/api/index-candles?" + query.toString(), { cache: "no-store" });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload?.ok !== true || payload.provider !== "UPSTOX" ||
        payload.index !== index || Number(payload.interval) !== interval ||
        !Array.isArray(payload.data?.data?.candles)) {
      const rateLimited = isUpstoxRateLimited(payload, response);
      return {
        index, interval,
        status: rateLimited ? "RATE LIMITED • PAUSED" : "DATA NOT READY",
        reason: formatCandleFailure(payload, response),
        rateLimited,
        retryAfterSeconds: Number(payload?.retryAfterSeconds) || Number(response.headers.get("Retry-After")) || null
      };
    }
    const validation = root.MultiMarketConfig?.validateCandleSnapshot(payload, payload.instrumentKey, interval);
    if (!validation?.valid) {
      return { index, interval, status: "DATA NOT READY", reason: validation?.reason || "VALIDATION_FAILED" };
    }
    const result = biasFromCandles(payload.data.data.candles, interval, {
      historical: options.historical === true
    });
    return {
      index, interval, status: result.bias, rsi: result.rsi, close: result.close,
      candleCount: result.count, lastCandleAt: result.lastCandleAt,
      biasDiagnostics: result.biasDiagnostics || null,
      excludedSessionCandles: result.excludedSessionCandles || 0,
      candles: result.candles || [], reason: result.reason || null, instrumentKey: payload.instrumentKey,
      receivedAt: payload.receivedAt
    };
  }

  function evaluateFutureVwap(rawCandles, now = Date.now(), options = {}) {
    if (!Array.isArray(rawCandles)) return { status: "FUTURES DATA NOT READY" };
    const dateFormatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
    });
    const today = dateFormatter.format(new Date(now));
    const sessionStart = Date.parse(today + "T09:15:00+05:30");
    const expiryTime = Number(options.expiry);
    const isExpiryDay = Number.isFinite(expiryTime) && expiryTime > 0 &&
      dateFormatter.format(new Date(expiryTime)) === today;
    const suppliedSessionEndMinute = Number(options.sessionEndMinute);
    const sessionEndMinute = [930, 945].includes(suppliedSessionEndMinute)
      ? suppliedSessionEndMinute : (isExpiryDay ? 930 : 945);
    const sessionEndHour = String(Math.floor(sessionEndMinute / 60)).padStart(2, "0");
    const sessionEndClockMinute = String(sessionEndMinute % 60).padStart(2, "0");
    const sessionEnd = Date.parse(today + "T" + sessionEndHour + ":" + sessionEndClockMinute + ":00+05:30");
    const sessionDurationMs = sessionEnd - sessionStart;
    const maximumSessionBars = Math.floor(sessionDurationMs / (5 * 60000));
    const completed = rawCandles.map(row => {
      const time = Date.parse(row?.[0]);
      const open = Number(row?.[1]), high = Number(row?.[2]);
      const low = Number(row?.[3]), close = Number(row?.[4]);
      const volume = Number(row?.[5]);
      return { time, open, high, low, close, volume };
    }).filter(bar =>
      Number.isFinite(bar.time) && bar.time >= sessionStart && bar.time < sessionEnd &&
      bar.time + 5 * 60000 <= sessionEnd && bar.time + 5 * 60000 <= now &&
      [bar.open, bar.high, bar.low, bar.close].every(value => Number.isFinite(value) && value > 0) &&
      bar.high >= Math.max(bar.open, bar.close) &&
      bar.low <= Math.min(bar.open, bar.close) &&
      bar.high >= bar.low && Number.isFinite(bar.volume) && bar.volume >= 0
    ).sort((a, b) => a.time - b.time);

    const minutesIntoSession = Math.max(0, Math.min(sessionDurationMs, now - sessionStart));
    const expectedBars = Math.min(maximumSessionBars,
      Math.max(0, Math.floor((minutesIntoSession - 5 * 60000) / (5 * 60000)) + 1));
    const minimumPositiveBars = Math.max(3, Math.ceil(expectedBars * 0.5));
    if (!completed.length) {
      return {
        status: "FUTURES VOLUME NOT READY",
        reason: "NO_COMPLETED_CURRENT_SESSION_FUTURES_CANDLE",
        sessionCandleCount: 0, positiveBars: 0, expectedBars, minimumPositiveBars,
        latestTime: null
      };
    }
    const latest = completed[completed.length - 1];
    const positive = completed.filter(bar => bar.volume > 0);
    if (now - (latest.time + 5 * 60000) > 10 * 60000 || latest.time > now + 30000) {
      return {
        status: "FUTURES DATA STALE",
        reason: "LATEST_COMPLETED_FUTURES_CANDLE_STALE",
        sessionCandleCount: completed.length, positiveBars: positive.length,
        expectedBars, minimumPositiveBars, latestTime: latest.time
      };
    }

    const density = expectedBars > 0 ? positive.length / expectedBars : 0;
    if (positive.length < minimumPositiveBars || density < 0.5) {
      return {
        status: "FUTURES VOLUME NOT READY",
        reason: "INSUFFICIENT_CURRENT_SESSION_VOLUME_BARS",
        sessionCandleCount: completed.length, positiveBars: positive.length,
        expectedBars, minimumPositiveBars, density, latestTime: latest.time
      };
    }

    // A three-candle (15-minute) same-time comparison reduces single-bar
    // noise. It still requires three prior complete sessions and volume above
    // that baseline before a directional VWAP confirmation can be issued.
    const relativeVolume = root.MarketMath?.evaluateIntradayRelativeVolume(rawCandles, now, {
      sessionEndMinute, windowBars: 3
    });
    const relativeVolumeAvailable = relativeVolume?.available === true;
    const volumeOK = relativeVolumeAvailable && relativeVolume.volumeOK === true;

    // VWAP is a price/volume calculation and remains measurable when the
    // relative-volume check is weak or its historical baseline is unavailable.
    // The scanner keeps those separate and will not confirm a side without
    // the independent 15-minute relative-volume gate.
    let totalVolume = 0;
    let totalPriceVolume = 0;
    const vwapByCandle = [];
    for (const bar of completed) {
      if (bar.volume > 0) {
        totalVolume += bar.volume;
        totalPriceVolume += ((bar.high + bar.low + bar.close) / 3) * bar.volume;
      }
      if (totalVolume > 0) {
        vwapByCandle.push({
          timestamp: new Date(bar.time).toISOString(),
          vwap: totalPriceVolume / totalVolume
        });
      }
    }
    if (!Number.isFinite(totalVolume) || totalVolume <= 0) {
      return { status: "FUTURES VOLUME NOT READY" };
    }
    return {
      status: "READY",
      vwapByCandle,
      vwap: totalPriceVolume / totalVolume,
      futureClose: latest.close,
      latestTime: latest.time,
      sessionCandleCount: completed.length,
      positiveBars: positive.length,
      expectedBars,
      minimumPositiveBars,
      density,
      volumeOK,
      relativeVolumeAvailable,
      relativeVolumeReason: relativeVolumeAvailable ? null :
        (relativeVolume?.reason || "RELATIVE_VOLUME_BASELINE_NOT_AVAILABLE"),
      volumeWindowMinutes: Number(relativeVolume?.windowMinutes) || 15,
      currentWindowVolume: Number.isFinite(relativeVolume?.comparisonVolume)
        ? relativeVolume.comparisonVolume : null,
      latestVolume: Number.isFinite(relativeVolume?.latestVolume)
        ? relativeVolume.latestVolume : null,
      volumeBaseline: Number.isFinite(relativeVolume?.averageVolume)
        ? relativeVolume.averageVolume : null,
      averageVolume: Number.isFinite(relativeVolume?.averageVolume)
        ? relativeVolume.averageVolume : null,
      volumeSamples: Number(relativeVolume?.historicalSamples) || 0
    };
  }

  function formatFutureQualityStatus(quality, contract = {}) {
    const status = String(quality?.status || "FUTURES DATA NOT READY");
    const details = [];
    if (Number.isFinite(quality?.sessionCandleCount) && Number.isFinite(quality?.expectedBars)) {
      details.push("SESSION BARS " + quality.sessionCandleCount + "/" + quality.expectedBars);
    }
    if (Number.isFinite(quality?.positiveBars) && Number.isFinite(quality?.minimumPositiveBars)) {
      details.push("POSITIVE VOLUME BARS " + quality.positiveBars +
        " (MIN " + quality.minimumPositiveBars + ")");
    }
    if (Number.isFinite(quality?.latestTime)) {
      details.push("LAST 5M " + new Date(quality.latestTime).toLocaleTimeString("en-IN", {
        timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit"
      }));
    }
    if (Number.isFinite(quality?.historicalSamples)) {
      details.push(quality.historicalSamples + "/" +
        (Number.isFinite(quality?.requiredHistoricalSamples) ? quality.requiredHistoricalSamples : 3) +
        " PRIOR SAME-TIME SESSIONS");
    }
    const volumeWindowMinutes = Number.isFinite(quality?.volumeWindowMinutes)
      ? quality.volumeWindowMinutes : 5;
    const comparisonVolume = Number.isFinite(quality?.currentWindowVolume)
      ? quality.currentWindowVolume : quality?.latestVolume;
    if (Number.isFinite(comparisonVolume) && Number.isFinite(quality?.averageVolume)) {
      const formatVolume = value => Math.round(value).toLocaleString("en-IN");
      details.push("LAST " + volumeWindowMinutes + "M VOL " + formatVolume(comparisonVolume) +
        " VS AVG " + formatVolume(quality.averageVolume));
    }
    const feed = contract?.candleDiagnostics;
    if (Number.isFinite(feed?.positiveVolumeTodayCount) && Number.isFinite(feed?.zeroVolumeTodayCount)) {
      details.push("TODAY POSITIVE/ZERO VOL " + feed.positiveVolumeTodayCount + "/" + feed.zeroVolumeTodayCount);
    }
    if (Number.isFinite(feed?.todayVolumeTotal)) {
      details.push("TODAY FUT VOL " + Math.round(feed.todayVolumeTotal).toLocaleString("en-IN"));
    }
    const contractName = String(contract?.tradingSymbol || contract?.instrumentKey || "").trim();
    if (contractName) details.push("CONTRACT " + contractName);
    if (Array.isArray(feed?.candidateAttempts) && feed.candidateAttempts.length > 1) {
      const attempts = feed.candidateAttempts.map(item =>
        String(item.symbol || item.instrumentKey || "FUT") + " " +
        Number(item.positive || 0) + "/" + Number(item.minimumPositive || 0) +
        (item.ready ? " READY" : "")
      );
      details.push("FUTURES CONTRACT CHECK " + attempts.join(" / "));
    }
    if (feed && Number.isFinite(feed.historicalCount) &&
        Number.isFinite(feed.intradayCount) && Number.isFinite(feed.completedTodayCount)) {
      details.push("API HIST " + feed.historicalCount + " • INTRA " + feed.intradayCount +
        " • TODAY " + feed.completedTodayCount);
      const lastApiCandle = feed.latestMergedAt || feed.latestIntradayAt || feed.latestHistoricalAt;
      if (lastApiCandle) {
        const lastApiTime = Date.parse(lastApiCandle);
        if (Number.isFinite(lastApiTime)) details.push("LATEST API " +
          new Date(lastApiTime).toLocaleString("en-IN", {
            timeZone: "Asia/Kolkata", day: "2-digit", month: "short",
            hour: "2-digit", minute: "2-digit"
          }));
      }
    }
    const rawExpiry = contract?.expiry;
    const numericExpiry = Number(rawExpiry);
    const expiryTime = Number.isFinite(numericExpiry) && numericExpiry > 0
      ? numericExpiry : Date.parse(String(rawExpiry || ""));
    if (Number.isFinite(expiryTime)) {
      details.push("EXP " + new Date(expiryTime).toLocaleDateString("en-IN", {
        timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric"
      }));
    }
    if (quality?.reason) details.push(String(quality.reason).replace(/_/g, " "));
    return [status, ...details].join(" • ");
  }

  function formatRawSessionDiagnostics(diagnostics, contract = {}) {
    if (!diagnostics || Number(diagnostics.interval) !== 5) return null;
    const formatTime = value => {
      const timestamp = Date.parse(value);
      return Number.isFinite(timestamp)
        ? new Date(timestamp).toLocaleTimeString("en-IN", {
            timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
          })
        : String(value || "--");
    };
    // Keep the calendar date with the exchange quote timestamp. A time-only
    // value can look like a future trade when the quote is actually stale.
    const formatDateTime = value => {
      const timestamp = Date.parse(value);
      return Number.isFinite(timestamp)
        ? new Date(timestamp).toLocaleString("en-IN", {
            timeZone: "Asia/Kolkata", day: "2-digit", month: "short",
            hour: "2-digit", minute: "2-digit", hourCycle: "h23"
          })
        : formatTime(value);
    };
    const formatRows = (rows, includeSource = false) =>
      (Array.isArray(rows) ? rows : []).map(row => {
        const volume = Number(row?.volume);
        const value = Number.isFinite(volume) ? Math.round(volume).toLocaleString("en-IN") : "?";
        const source = includeSource && row?.source
          ? (row.source === "INTRADAY" ? "/I" : row.source === "HISTORICAL" ? "/H" : "/?")
          : "";
        return formatTime(row?.timestamp) + "=" + value + source;
      }).join(",");
    const historicalRows = Array.isArray(diagnostics.historicalSession) ? diagnostics.historicalSession : [];
    const intradayRows = Array.isArray(diagnostics.intradaySession) ? diagnostics.intradaySession : [];
    const mergedRows = Array.isArray(diagnostics.mergedSession) ? diagnostics.mergedSession : [];
    const historical = formatRows(historicalRows);
    const intraday = formatRows(intradayRows);
    const merged = formatRows(mergedRows, true);
    const missing = Array.isArray(diagnostics.missingTimestamps) ? diagnostics.missingTimestamps : [];
    const zero = Array.isArray(diagnostics.zeroVolumeTimestamps) ? diagnostics.zeroVolumeTimestamps : [];
    const gapRange = missing.length
      ? " • GAPS " + missing.length + "/" + (Number(diagnostics.expectedCount) || "?") +
        " [" + formatTime(missing[0]) + "-" + formatTime(missing[missing.length - 1]) + "]"
      : " • GAPS 0";
    const quote = diagnostics.marketQuote || {};
    const formatNumber = value => Number.isFinite(Number(value))
      ? Math.round(Number(value)).toLocaleString("en-IN") : "--";
    const quoteSummary = ["READY", "STALE"].includes(quote.status)
      ? " • QUOTE " + (quote.status === "STALE" ? "STALE" : "CURRENT") +
        " • VOL " + formatNumber(quote.dailyVolume) +
        " VS CANDLE Σ " + formatNumber(quote.candleVolumeTotal) +
        " (Δ " + formatNumber(quote.volumeDifference) + ")" +
        " • LAST TRADE " + formatDateTime(quote.lastTradeAt) +
        " • OI " + formatNumber(quote.openInterest) +
        " • BID " + formatNumber(quote.bestBidPrice) + "x" + formatNumber(quote.bestBidQuantity) +
        " / ASK " + formatNumber(quote.bestAskPrice) + "x" + formatNumber(quote.bestAskQuantity)
      : " • QUOTE " + String(quote.status || "NOT RETURNED") +
        (quote.httpStatus ? " HTTP " + quote.httpStatus : "");
    const contractName = String(contract.tradingSymbol || contract.instrumentKey || "").trim();
    const rawExpiry = Number(contract.expiry);
    const contractExpiry = Number.isFinite(rawExpiry) && rawExpiry > 0
      ? new Date(rawExpiry).toLocaleDateString("en-IN", {
          timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric"
        }) : "--";
    const contractSummary = " • FUT " + (contractName || "--") + " • EXP " + contractExpiry;
    const api = contract.candleDiagnostics || {};
    const rawApiCounts = Number.isFinite(api.historicalCount) &&
      Number.isFinite(api.intradayCount) && Number.isFinite(api.mergedCount)
      ? " • API RAW H/I/M " + api.historicalCount + "/" + api.intradayCount + "/" + api.mergedCount
      : " • API RAW H/I/M --";
    const apiLastTimes = [
      ["H", api.latestHistoricalAt], ["I", api.latestIntradayAt], ["M", api.latestMergedAt]
    ].filter(([, value]) => value).map(([label, value]) => label + " " + formatDateTime(value));
    const apiLastSummary = " • LAST RAW " + (apiLastTimes.length ? apiLastTimes.join(" / ") : "H/I/M --");
    const candidateSummary = Array.isArray(api.candidateAttempts) && api.candidateAttempts.length
      ? " • CONTRACT CHECK " + api.candidateAttempts.map(item =>
          String(item.symbol || "FUT").replace(/^BANKEX FUT /, "") + " " +
          Number(item.positive || 0) + "/" + Number(item.minimumPositive || 0) +
          (item.ready ? " READY" : "")
        ).join(" / ")
      : "";
    return "BANKEX RAW 5M" + contractSummary + rawApiCounts + apiLastSummary + candidateSummary +
      " • HIST API TODAY[" + historicalRows.length + ":" + (historical || "--") +
      "] • I[" + (intraday || "--") + "] • M[" + (merged || "--") +
      "] • ZERO " + zero.length + "/" + mergedRows.length + quoteSummary + gapRange;
  }

  function hasExplicitlyMissingCurrentSessionFutures(payload) {
    const count = Number(payload?.candleDiagnostics?.completedTodayCount);
    return Number.isInteger(count) && count === 0;
  }

  async function fetchFutureConfirmation(index, expectedSpot) {
    // A single 5m spot bias must not decide futures direction for every
    // timeframe. Fetch and validate VWAP once, then compare it with each
    // candidate timeframe's own technical side in applyCandidateAnalysis.
    if (!Number.isFinite(expectedSpot) || expectedSpot <= 0) {
      return { status: "SPOT DATA NOT READY" };
    }
    const query = new URLSearchParams({ index, interval: "5" });
    if (index === "BANKEX") query.set("diagnostics", "1");
    const endpoint = API + "/api/index-futures-candles?" + query.toString();
    const response = await fetchWithTimeout(endpoint, { cache: "no-store" });
    const payload = await response.json().catch(() => ({}));
    const identityMatches = payload.index === index;
    if (!response.ok || payload?.ok !== true || payload.provider !== "UPSTOX" ||
        !identityMatches || Number(payload.interval) !== 5 ||
        !Array.isArray(payload.data?.data?.candles)) {
      const rateLimited = isUpstoxRateLimited(payload, response);
      const detail = payload?.error || (!identityMatches ? "FUTURES_INDEX_IDENTITY_MISMATCH" : "FUTURES_RESPONSE_INVALID");
      return {
        status: rateLimited
          ? "FUTURES RATE LIMITED • SIGNAL LOCKED"
          : "FUTURES DATA NOT READY • " + detail + (response.status ? " • HTTP " + response.status : ""),
        rateLimited,
        retryAfterSeconds: rateLimited
          ? Number(payload?.retryAfterSeconds) || Number(response.headers.get("Retry-After")) || null
          : null
      };
    }
    const receivedAt = Date.parse(payload.receivedAt || "");
    if (!Number.isFinite(receivedAt)) {
      return { status: "FUTURES DATA STALE • RECEIVED_AT_INVALID", dataResponseReceived: true };
    }
    const responseAgeMs = Date.now() - receivedAt;
    if (responseAgeMs > 120000 || responseAgeMs < -30000) {
      return {
        status: "FUTURES DATA STALE • RESPONSE AGE " + Math.round(responseAgeMs / 1000) + "S",
        dataResponseReceived: true
      };
    }
    const quality = evaluateFutureVwap(payload.data.data.candles, Date.now(), {
      expiry: payload.expiry,
      sessionEndMinute: payload.sessionEndMinute
    });
    const diagnosticsText = index === "BANKEX"
      ? formatRawSessionDiagnostics(payload.sessionDiagnostics, payload)
      : null;
    if (index === "BANKEX" && hasExplicitlyMissingCurrentSessionFutures(payload)) {
      return {
        status: "BANKEX NO CURRENT-SESSION FUTURES DATA • VWAP NOT AVAILABLE",
        dataResponseReceived: true,
        receivedAt: payload.receivedAt,
        diagnosticsText
      };
    }
    if (quality.status !== "READY") {
      return {
        status: formatFutureQualityStatus(quality, payload),
        dataResponseReceived: true,
        diagnosticsText
      };
    }
    return {
      status: "FUTURES VWAP READY",
      vwap: quality.vwap,
      vwapByCandle: quality.vwapByCandle,
      latestTime: quality.latestTime,
      futureClose: quality.futureClose,
      volumeOK: quality.volumeOK === true,
      relativeVolumeAvailable: quality.relativeVolumeAvailable === true,
      relativeVolumeReason: quality.relativeVolumeReason || null,
      volumeWindowMinutes: quality.volumeWindowMinutes,
      currentWindowVolume: quality.currentWindowVolume,
      volumeBaseline: quality.volumeBaseline,
      volumeSamples: quality.volumeSamples,
      dataResponseReceived: true,
      receivedAt: payload.receivedAt,
      diagnosticsText
    };
  }

  function countDirectionalFutureConfirmations(rows) {
    return INDEXES.filter(index => (Array.isArray(rows) ? rows : []).some(row =>
      row.index === index &&
      /^(BULLISH|BEARISH) VWAP CONFIRM(?: • VOLUME BELOW AVERAGE)?$/.test(String(row.futuresStatus || ""))
    )).length;
  }

  function futureStatusForSide(futuresData, side) {
    const status = String(futuresData?.status || "FUTURES DATA NOT READY");
    if (!status.startsWith("FUTURES VWAP READY")) return status;
    const vwap = Number(futuresData?.vwap);
    const futureClose = Number(futuresData?.futureClose);
    if (!Number.isFinite(vwap) || vwap <= 0 ||
        !Number.isFinite(futureClose) || futureClose <= 0) {
      return "FUTURES VWAP DATA NOT READY";
    }
    if (futuresData.relativeVolumeAvailable === false) {
      return "FUTURES RELATIVE VOLUME NOT READY" +
        (futuresData.relativeVolumeReason ? " • " + futuresData.relativeVolumeReason : "");
    }
    let directionalConfirmation = null;
    if (side === "BULLISH") {
      directionalConfirmation = futureClose > vwap ? "BULLISH VWAP CONFIRM" : null;
    } else if (side === "BEARISH") {
      directionalConfirmation = futureClose < vwap ? "BEARISH VWAP CONFIRM" : null;
    } else {
      return "FUTURES VWAP READY";
    }
    if (!directionalConfirmation) return "FUTURES DIRECTION CONFLICT";
    // Below-average relative volume lowers confirmation strength, but it does
    // not erase a fresh, directionally aligned VWAP. The option engine scores
    // this as neutral; stale/sparse feeds and missing baselines remain hard stops.
    return futuresData.volumeOK === false
      ? directionalConfirmation + " • VOLUME BELOW AVERAGE"
      : directionalConfirmation;
    return "FUTURES VWAP READY";
  }

  async function fetchBreadth(index) {
    try {
      const response = await fetchWithTimeout(API + "/api/index-breadth?index=" + encodeURIComponent(index), { cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload?.ok !== true || payload.provider !== "UPSTOX" ||
          payload.index !== index ||
          !["WEIGHTED_CONSTITUENT", "UNWEIGHTED_ADVANCE_DECLINE"].includes(payload.mode) ||
          !Array.isArray(payload.constituents) || !Array.isArray(payload.quotes)) {
        const rateLimited = isUpstoxRateLimited(payload, response);
        return {
          valid: false,
          status: rateLimited ? "BREADTH RATE LIMITED • SIGNAL LOCKED" : "BREADTH NOT READY",
          reason: payload.details || payload.error || "BREADTH_FEED_UNAVAILABLE",
          rateLimited,
          retryAfterSeconds: rateLimited
            ? Number(payload?.retryAfterSeconds) || Number(response.headers.get("Retry-After")) || null
            : null
        };
      }
      const snapshot = {
        index, exchange: payload.exchange, source: payload.source,
        weightSource: payload.weightSource, weightAsOf: payload.weightAsOf,
        asOf: payload.asOf, receivedAt: payload.receivedAt,
        constituents: payload.constituents, quotes: payload.quotes
      };
      const evaluated = payload.mode === "WEIGHTED_CONSTITUENT"
        ? root.MultiIndexBreadth?.evaluate(snapshot)
        : root.MultiIndexBreadth?.evaluateAdvanceDecline(snapshot);
      return evaluated?.valid ? evaluated : {
        valid: false, status: "BREADTH NOT READY", reason: evaluated?.reason || "BREADTH_VALIDATION_FAILED"
      };
    } catch (error) {
      return {
        valid: false, status: "BREADTH NOT READY",
        reason: "BREADTH_REQUEST_FAILED: " + String(error?.message || error).slice(0, 100)
      };
    }
  }

  function classifyOptionExpiry(expiry, availableExpiries) {
    const target = String(expiry || "");
    const dates = [...new Set((Array.isArray(availableExpiries) ? availableExpiries : [])
      .map(value => String(value || ""))
      .filter(value => /^\d{4}-\d{2}-\d{2}$/.test(value)))].sort();
    if (!dates.includes(target)) return "UNVERIFIED";
    const sameMonth = dates.filter(value => value.slice(0, 7) === target.slice(0, 7));
    return sameMonth.length && sameMonth[sameMonth.length - 1] === target
      ? "MONTHLY" : "WEEKLY";
  }

  function formatOptionExpiryCoverage(items) {
    const types = [...new Set((Array.isArray(items) ? items : [])
      .map(item => String(item?.expiryType || "UNVERIFIED")))];
    if (!types.length || types.includes("UNVERIFIED")) return "EXPIRY TYPE UNVERIFIED";
    return types.sort().join(" + ");
  }

  async function fetchOptionExpiry(index, expiry, expectedSpot) {
    // One generic endpoint owns the exact NSE/BSE index-key and expiry mapping,
    // including NIFTY. Avoid having a separate legacy NIFTY data path.
    const query = new URLSearchParams({ index, expiry });
    const response = await fetchWithTimeout(API + "/api/index-option-chain?" + query.toString(), { cache: "no-store" });
    const payload = await response.json().catch(() => ({}));
    const identityMatches = payload.index === index;
    if (!response.ok || payload?.ok !== true || payload.provider !== "UPSTOX" ||
        !identityMatches || !Array.isArray(payload.data) || payload.data.length < 5) {
      const rateLimited = isUpstoxRateLimited(payload, response);
      return {
        requestedExpiry: expiry, ready: false,
        reason: payload.error || "OPTION_CHAIN_UNAVAILABLE",
        rateLimited,
        retryAfterSeconds: rateLimited
          ? Number(payload?.retryAfterSeconds) || Number(response.headers.get("Retry-After")) || null
          : null
      };
    }
    const spot = Number(payload.underlyingSpotPrice ?? payload.data?.[0]?.underlyingSpotPrice);
    const receivedAt = Date.parse(payload.receivedAt || "");
    const resolvedExpiry = String(payload.expiry || payload.data[0]?.expiry || "");
    const validExpiry = /^\d{4}-\d{2}-\d{2}$/.test(resolvedExpiry);
    const validRows = validExpiry && payload.data.every(row =>
      Number.isFinite(Number(row.strikePrice)) && Number(row.strikePrice) > 0 &&
      Number.isFinite(Number(row.underlyingSpotPrice)) && Number(row.underlyingSpotPrice) > 0 &&
      String(row.expiry || resolvedExpiry) === resolvedExpiry
    );
    if (!validRows || !Number.isFinite(spot) || spot <= 0 ||
        !Number.isFinite(expectedSpot) || expectedSpot <= 0 ||
        Math.abs(spot - expectedSpot) / expectedSpot > 0.005 ||
        !Number.isFinite(receivedAt) || Date.now() - receivedAt > 120000 || receivedAt - Date.now() > 30000) {
      return { requestedExpiry: expiry, ready: false, reason: "OPTION_CHAIN_DATA_INVALID_OR_STALE" };
    }
    return {
      expiry: resolvedExpiry, ready: true, spot, rowCount: payload.data.length,
      expiryType: classifyOptionExpiry(resolvedExpiry, payload.availableExpiries),
      availableExpiries: Array.isArray(payload.availableExpiries) ? payload.availableExpiries : [],
      receivedAt: payload.receivedAt, rows: payload.data, expectedSpot
    };
  }

  async function fetchOptionStatus(index, expectedSpot) {
    if (!Number.isFinite(expectedSpot) || expectedSpot <= 0) {
      return { status: "SPOT DATA NOT READY", chains: [] };
    }
    const uniqueExpiries = snapshots => {
      const byExpiry = new Map();
      for (const item of snapshots.filter(row => row?.ready)) {
        if (!byExpiry.has(item.expiry)) byExpiry.set(item.expiry, item);
      }
      return [...byExpiry.values()].sort((a, b) => a.expiry.localeCompare(b.expiry));
    };
    const fetchPair = async selectors => {
      const snapshots = await Promise.all(selectors.map(expiry =>
        fetchOptionExpiry(index, expiry, expectedSpot).catch(error => ({
          requestedExpiry: expiry, ready: false,
          reason: "OPTION_CHAIN_REQUEST_FAILED • " + String(error?.message || error).slice(0, 90)
        }))
      ));
      const rateLimit = snapshots.find(row => row?.rateLimited);
      return { available: uniqueExpiries(snapshots), rateLimit: rateLimit || null };
    };
    const paused = trigger => ({
      status: "OPTIONS RATE LIMITED • SIGNAL LOCKED",
      chains: [],
      rateLimited: true,
      retryAfterSeconds: Number(trigger?.retryAfterSeconds) || null
    });

    // Validate the two nearest listed expiries, regardless of whether either
    // one is weekly or month-end monthly. This avoids skipping a nearer monthly
    // expiry when two later weekly contracts are also listed.
    const nearestResult = await fetchPair(["nearest_expiry", "next_expiry"]);
    if (nearestResult.rateLimit) return paused(nearestResult.rateLimit);
    let available = nearestResult.available;
    if (available.length < 2) {
      const monthlyResult = await fetchPair(["current_month", "next_month"]);
      if (monthlyResult.rateLimit) return paused(monthlyResult.rateLimit);
      available = uniqueExpiries([...available, ...monthlyResult.available]);
    }
    if (available.length < 2) {
      const farResult = await fetchPair(["far_week", "far_month"]);
      if (farResult.rateLimit) return paused(farResult.rateLimit);
      available = uniqueExpiries([...available, ...farResult.available]);
    }
    if (available.length < 2) {
      return {
        status: available.length ? "SINGLE EXPIRY • SIGNAL LOCKED" : "OPTIONS NOT READY",
        chains: available.map(item => ({
          expiry: item.expiry, expectedSpot: item.expectedSpot, data: item.rows
        }))
      };
    }
    available = available.slice(0, 2);
    const coverage = formatOptionExpiryCoverage(available);
    return {
      status: "TWO EXPIRY RESPONSES RECEIVED • " + coverage,
      chains: available.map(item => ({
        expiry: item.expiry, expiryType: item.expiryType,
        expectedSpot: item.expectedSpot,
        receivedAt: item.receivedAt, data: item.rows
      }))
    };
  }

  async function runPool(tasks, concurrency, onResult = null, gapMs = 0) {
    const output = new Array(tasks.length);
    let cursor = 0;
    async function worker() {
      while (cursor < tasks.length) {
        const index = cursor++;
        // Candle scans are deliberately paced to avoid bursting Upstox's REST quota.
        const delayMs = typeof gapMs === "function" ? Number(gapMs(index)) : Number(gapMs);
        if (delayMs > 0 && index > 0) {
          await new Promise(resolve => setTimeout(resolve, delayMs));
        }
        try { output[index] = await tasks[index](); }
        catch (error) {
          output[index] = { index: "—", interval: "—", status: "DATA NOT READY",
            reason: String(error?.message || error).slice(0, 100) };
        }
        if (typeof onResult === "function") onResult(output[index], index);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
    return output;
  }

  // Warm the six dashboard overview feeds independently of the slower exchange
  // status check. The same validated batch is reused by the full scanner so
  // opening the overview does not add duplicate candle requests.
  async function warmOverview() {
    if (overviewWarmPromise) return overviewWarmPromise;
    if (overviewWarmResults && Date.now() - overviewWarmAt <= OVERVIEW_WARM_REUSE_MS) {
      return overviewWarmResults;
    }

    overviewWarmPromise = (async () => {
      const tasks = INDEXES.map(index => async () => {
        try {
          return await fetchOne(index, 5, { historical: true });
        } catch (error) {
          return {
            index, interval: 5, status: "DATA NOT READY",
            reason: String(error?.message || error).slice(0, 100)
          };
        }
      });
      const results = await runPool(tasks, PRIMARY_CONCURRENCY);
      overviewWarmResults = results;
      overviewWarmAt = Date.now();

      const rows = lastResults.length === INDEXES.length * TIMEFRAMES.length
        ? lastResults.map(item => ({ ...item }))
        : makeUnavailableRows("OVERVIEW_FEEDS_LOADING");
      for (const item of results) {
        const indexOffset = INDEXES.indexOf(item.index);
        const intervalOffset = TIMEFRAMES.indexOf(5);
        if (indexOffset < 0 || intervalOffset < 0) continue;
        const rowIndex = indexOffset * TIMEFRAMES.length + intervalOffset;
        const previous = rows[rowIndex] || {};
        rows[rowIndex] = {
          ...previous,
          ...item,
          overviewBatchReady: true,
          optionStatus: previous.optionStatus || "CHECKING",
          futuresStatus: previous.futuresStatus || "CHECKING",
          breadthStatus: previous.breadthStatus || "CHECKING",
          signalStatus: "WAIT • VALIDATION PENDING",
          selectedContract: "--"
        };
      }
      lastResults = rows;
      lastScanAt = new Date();

      const limited = results.find(item => item?.rateLimited);
      if (limited) {
        rateLimitCooldownUntil = Math.max(
          rateLimitCooldownUntil,
          Date.now() + rateLimitRetrySeconds(limited) * 1000
        );
      }
      return results;
    })().catch(() => null).finally(() => {
      overviewWarmPromise = null;
    });

    return overviewWarmPromise;
  }

  async function fetchPrimaryResults(tasks) {
    const warmed = await warmOverview();
    const byIndex = new Map((Array.isArray(warmed) ? warmed : [])
      .map(item => [item.index, item]));
    const now = Date.now();
    const primaryTasks = INDEXES.map((index, offset) => {
      const cached = byIndex.get(index);
      const receivedAt = Date.parse(cached?.receivedAt || "");
      const age = now - receivedAt;
      const reusable = cached?.rateLimited ||
        (cached?.instrumentKey && Number.isFinite(receivedAt) &&
          age >= -30000 && age <= OVERVIEW_WARM_REUSE_MS);
      return reusable ? async () => cached : tasks[offset];
    });
    return runPool(primaryTasks, PRIMARY_CONCURRENCY);
  }

  function requiredConfirmationIntervals(interval) {
    const map = {
      1: [15, 30], 2: [15, 30], 3: [15, 30], 5: [15, 30],
      10: [15, 30], 15: [30, 60], 30: [60, 120],
      60: [120, 240], 120: [240]
    };
    return map[Number(interval)] || [];
  }

  function isFreshCandleRow(row, now = Date.now()) {
    const interval = Number(row?.interval);
    const candleAt = Date.parse(row?.lastCandleAt || "");
    if (!Number.isFinite(interval) || interval <= 0 || !Number.isFinite(candleAt)) return false;
    // Candle timestamps are start times; use the completed candle's close time
    // so the freshness gate matches the live feed's completed-bar semantics.
    const ageMs = now - (candleAt + interval * 60000);
    return ageMs >= -30000 && ageMs <= Math.max(2, interval * 2) * 60000;
  }

  function evaluateMultiTimeframeAlignment(results, index, side, interval = 5, now = Date.now()) {
    if (!["BULLISH", "BEARISH"].includes(side)) {
      return { valid: false, reason: "NO_CONFIRMED_DIRECTION" };
    }
    const required = requiredConfirmationIntervals(interval);
    if (!required.length) {
      return { valid: false, reason: "HIGHER_TIMEFRAME_CONFIRMATION_UNAVAILABLE" };
    }
    const expected = side === "BULLISH" ? "BULLISH BIAS" : "BEARISH BIAS";
    for (const timeframe of required) {
      const row = results.find(item => item.index === index && item.interval === timeframe);
      if (!row || !["BULLISH BIAS", "BEARISH BIAS", "SIDEWAYS / MIXED"].includes(row.status)) {
        return { valid: false, reason: timeframe + "M_DATA_NOT_READY" };
      }
      if (!isFreshCandleRow(row, now)) {
        return { valid: false, reason: timeframe + "M_CANDLE_STALE_OR_UNVERIFIED" };
      }
      // For 1m–10m setups, fresh SIDEWAYS/MIXED 15m/30m context is
      // neutral rather than a veto. An explicitly opposing higher timeframe
      // still blocks the candidate; all other signal-quality gates stay intact.
      if (row.status === "SIDEWAYS / MIXED" && Number(interval) <= 10) continue;
      if (row.status !== expected) {
        return { valid: false, reason: timeframe + "M_DIRECTION_NOT_ALIGNED" };
      }
    }
    return { valid: true, reason: required.map(timeframe => timeframe + "M").join("_") + "_DIRECTION_ALIGNED" };
  }

  function makeUnavailableRows(reason = "SCAN_REFRESH_FAILED") {
    return INDEXES.flatMap(index => TIMEFRAMES.map(interval => ({
      index, interval, status: "DATA NOT READY", rsi: null, close: null,
      candleCount: null, candles: undefined, reason,
      optionStatus: "OPTIONS NOT READY",
      futuresStatus: "FUTURES DATA NOT READY",
      breadthStatus: "BREADTH NOT READY",
      signalStatus: "WAIT • " + reason,
      selectedContract: "--"
    })));
  }

  function isFreshSignalCandidate(row, now = Date.now()) {
    if (!row || !["BUY CE", "BUY PE"].includes(row.signalStatus) ||
        row.optionAnalysis?.action !== "PRELIMINARY_CANDIDATE") return false;
    const validatedAt = Date.parse(row.optionAnalysis.validatedAt || "");
    const age = now - validatedAt;
    return Number.isFinite(validatedAt) && age >= -30000 && age <= SIGNAL_VALIDATION_MAX_AGE_MS &&
      isFreshCandleRow(row, now);
  }

  // Hand a validated option candidate to the paper monitor as soon as it
  // appears during the progressive scan. Do not wait for all 60 candle feeds.
  // A candidate is forwarded once per index/timeframe/candle/contract per scan.
  function publishPaperCandidateProgress(rows, notifiedKeys = new Set(),
      stage = "EARLY TIMEFRAME SIGNAL AVAILABLE", now = Date.now()) {
    const paperMonitor = root.MultiIndexPaperTrading;
    if (!Array.isArray(rows) || !(notifiedKeys instanceof Set) ||
        typeof paperMonitor?.onScanProgress !== "function") return 0;
    let hasNewCandidate = false;
    for (const row of rows) {
      if (!isFreshSignalCandidate(row, now)) continue;
      const contract = row.optionAnalysis?.contract || {};
      const key = [
        row.index, row.interval, row.lastCandleAt,
        contract.instrumentKey || ""
      ].join("|");
      if (!key || notifiedKeys.has(key)) continue;
      notifiedKeys.add(key);
      hasNewCandidate = true;
    }
    if (!hasNewCandidate) return 0;
    paperMonitor.onScanProgress(rows, {
      stage, receivedAt: now, complete: false, historical: false
    });
    return 1;
  }

  function countGatedSetups(results, now = Date.now()) {
    return results.filter(item =>
      isFreshSignalCandidate(item, now) ||
      item.signalStatus === "GATED • CE SETUP" ||
      item.signalStatus === "GATED • PE SETUP"
    ).length;
  }

  function formatBreadthStatus(breadthData) {
    if (!breadthData || breadthData.valid !== true) {
      return "BREADTH NOT READY • " + (breadthData?.reason || "BREADTH_FEED_UNAVAILABLE");
    }
    if (breadthData.mode === "UNWEIGHTED_ADVANCE_DECLINE") {
      return "UNWEIGHTED • " + breadthData.status + " • " +
        (breadthData.exchange === "BSE"
          ? "BSE OFFICIAL WEIGHTS NOT CONFIGURED"
          : "OFFICIAL WEIGHTED COMPONENTS NOT CONFIGURED") +
        " • NOT SIGNAL CONFIRMATION";
    }
    return String(breadthData.status || "BREADTH NOT READY");
  }

  function applyBreadthSnapshot(item, breadthData) {
    item.breadthValid = breadthData?.valid === true;
    item.breadthMode = typeof breadthData?.mode === "string" ? breadthData.mode : null;
    item.breadthSignalGrade = item.breadthValid && item.breadthMode === "WEIGHTED_CONSTITUENT";
    item.breadthStatus = formatBreadthStatus(breadthData);
    return item;
  }

  function summarizeBreadthReadiness(results) {
    const rows = INDEXES.map(index =>
      (Array.isArray(results) ? results : []).find(item => item.index === index && Number(item.interval) === 5)
    );
    const checkedRows = rows.filter(row => {
      if (!row) return false;
      if (typeof row.breadthValid === "boolean") return true;
      const status = String(row.breadthStatus || "").toUpperCase();
      return Boolean(status) && status !== "CHECKING" && status !== "REFRESHING";
    });
    const unweightedMonitoring = rows.filter(row => {
      const status = String(row?.breadthStatus || "").toUpperCase();
      return row?.breadthMode === "UNWEIGHTED_ADVANCE_DECLINE" ||
        status.includes("UNWEIGHTED") || status.includes("ADVANCE/DECLINE");
    }).length;
    const weightedReady = rows.filter(row => {
      if (!row) return false;
      const status = String(row.breadthStatus || "").toUpperCase();
      if (row.breadthMode === "UNWEIGHTED_ADVANCE_DECLINE" ||
          status.includes("UNWEIGHTED") || status.includes("ADVANCE/DECLINE")) return false;
      if (row.breadthSignalGrade === true) return true;
      if (row.breadthValid === true && row.breadthMode === "WEIGHTED_CONSTITUENT") return true;
      return /BULLISH BREADTH CONFIRM|BEARISH BREADTH CONFIRM|MIXED \/ NO BREADTH CONFIRMATION/.test(status);
    }).length;
    return {
      checked: checkedRows.length,
      weightedReady,
      unweightedMonitoring,
      unavailable: Math.max(0, checkedRows.length - weightedReady - unweightedMonitoring)
    };
  }

  // Keep completed option/futures/breadth checks visible while the 54
  // secondary candle timeframes are still loading.
  function applyValidationToProgressRows(progressRows, optionMap, futuresMap, breadthMap) {
    for (const item of progressRows) {
      const optionData = optionMap.get(item.index) || { status: "OPTIONS NOT READY" };
      const breadthData = breadthMap.get(item.index) || {
        valid: false, status: "BREADTH NOT READY", reason: "BREADTH_FEED_UNAVAILABLE"
      };
      const futuresEntry = futuresMap.get(item.index);
      const futuresData = typeof futuresEntry === "string"
        ? { status: futuresEntry } : (futuresEntry || {});
      item.optionStatus = optionData.status;
      item.futuresStatus = futuresData.status || "FUTURES DATA NOT READY";
      item.futuresDataReceived = futuresData.dataResponseReceived === true;
      item.futuresDiagnostics = typeof futuresData.diagnosticsText === "string"
        ? futuresData.diagnosticsText : null;
      applyBreadthSnapshot(item, breadthData);
      item.signalStatus = "WAIT • SCANNER COMPLETING TIMEFRAME FEEDS";
      item.selectedContract = "--";
    }
    return progressRows;
  }

  function applyCandidateAnalysis(item, results, optionMap, futuresMap, breadthMap, now = Date.now()) {
    const side = item.status === "BULLISH BIAS" ? "BULLISH" :
      item.status === "BEARISH BIAS" ? "BEARISH" : null;
    item.optionAnalysis = null;
    if (!side) {
      item.signalStatus = "WAIT • NO CLEAR TECHNICAL DIRECTION";
      item.selectedContract = "--";
      return false;
    }

    const required = requiredConfirmationIntervals(item.interval);
    if (!required.length) {
      item.signalStatus = "WAIT • HIGHER TIMEFRAME CONFIRMATION UNAVAILABLE";
      item.selectedContract = "--";
      return false;
    }
    if (!isFreshCandleRow(item, now)) {
      item.signalStatus = "WAIT • SIGNAL CANDLE STALE OR UNVERIFIED";
      item.selectedContract = "--";
      return false;
    }
    for (const timeframe of required) {
      const confirmation = results.find(row => row.index === item.index && row.interval === timeframe);
      if (!confirmation || !["BULLISH BIAS", "BEARISH BIAS", "SIDEWAYS / MIXED"].includes(confirmation.status)) {
        item.signalStatus = "WAIT • " + timeframe + "M CONFIRMATION PENDING";
        item.selectedContract = "--";
        return false;
      }
      if (!isFreshCandleRow(confirmation, now)) {
        item.signalStatus = "WAIT • " + timeframe + "M_CANDLE_STALE_OR_UNVERIFIED";
        item.selectedContract = "--";
        return false;
      }
    }

    const fiveMinute = results.find(row => row.index === item.index && row.interval === 5);
    if (!fiveMinute ||
        !["BULLISH BIAS", "BEARISH BIAS", "SIDEWAYS / MIXED"].includes(fiveMinute.status) ||
        !Number.isFinite(fiveMinute.close) || !isFreshCandleRow(fiveMinute, now)) {
      item.signalStatus = "WAIT • FRESH 5M SPOT CANDLE REQUIRED";
      item.selectedContract = "--";
      return false;
    }

    const previousSessionLevels = root.DashboardMarketLevels?.calculatePreviousSessionLevels?.(
      fiveMinute.candles, now, 5, 60
    ) || null;
    if (!previousSessionLevels) {
      item.signalStatus = "WAIT • PREVIOUS SESSION PDH/PDL NOT READY";
      item.selectedContract = "--";
      item.optionAnalysis = { action: "WAIT", reason: "PREVIOUS_SESSION_LEVELS_NOT_READY" };
      return false;
    }
    item.previousSessionLevels = {
      date: previousSessionLevels.date,
      high: previousSessionLevels.high,
      low: previousSessionLevels.low
    };

    const optionData = optionMap.get(item.index) || { status: "OPTIONS NOT READY", chains: [] };
    const breadthData = breadthMap.get(item.index) || {
      valid: false, status: "BREADTH NOT READY", reason: "BREADTH_FEED_UNAVAILABLE"
    };
    const futuresEntry = futuresMap.get(item.index);
    const futuresData = typeof futuresEntry === "string" ? { status: futuresEntry } : (futuresEntry || {});
    const futuresStatus = futureStatusForSide(futuresData, side);
    // Display the candidate timeframe's own futures direction, not the
    // index-wide 5m technical bias used by the old implementation.
    item.futuresStatus = futuresStatus;
    const expectedBreadth = side === "BULLISH"
      ? "BULLISH BREADTH CONFIRM" : "BEARISH BREADTH CONFIRM";
    const trendContext = {
      rsi: item.rsi,
      biasDiagnostics: item.biasDiagnostics,
      futuresAligned: String(futuresStatus).startsWith(side + " VWAP CONFIRM"),
      futuresVolumeOK: futuresData.volumeOK === true,
      breadthAligned: breadthData?.valid === true && breadthData?.status === expectedBreadth
    };
    const priceAction = root.MultiIndexPriceAction?.analyze(
      item.candles, side, {
        interval: item.interval, now, maxRiskPct: 1, rewardRisk: 1.5,
        trendContext,
        previousSessionLevels
      }
    );
    if (["PDL_RECLAIM_RETEST_REQUIRED", "PDH_REJECTION_RETEST_REQUIRED",
      "PREVIOUS_SESSION_LEVELS_SESSION_CANDLES_NOT_READY"].includes(priceAction?.reason)) {
      item.signalStatus = "WAIT • " + priceAction.reason;
      item.selectedContract = "--";
      item.optionAnalysis = { action: "WAIT", reason: priceAction.reason, priceAction };
      return false;
    }

    const analysis = root.MultiIndexOptionEngine?.evaluate({
      technical: item,
      futuresStatus,
      futuresReceivedAt: futuresData.receivedAt,
      breadth: breadthData,
      chains: optionData.chains,
      spot: fiveMinute.close,
      priceAction
    }) || { action: "WAIT", reason: "OPTION_ENGINE_NOT_LOADED" };

    if (analysis.action === "PRELIMINARY_CANDIDATE") {
      const alignment = evaluateMultiTimeframeAlignment(results, item.index, analysis.side, item.interval, now);
      if (!alignment.valid) {
        item.signalStatus = "WAIT • " + alignment.reason;
        item.selectedContract = "--";
        item.optionAnalysis = { ...analysis, action: "WAIT", reason: alignment.reason };
        return false;
      }
      item.signalStatus = analysis.optionType === "CE" ? "BUY CE" : "BUY PE";
      item.selectedContract = analysis.contract
        ? analysis.contract.strikePrice + " " + analysis.contract.optionType + " • " + analysis.contract.expiry +
          (analysis.underlyingPlan ? " • Spot E " + analysis.underlyingPlan.entry.toFixed(2) +
            " / SL " + analysis.underlyingPlan.stopLoss.toFixed(2) +
            " / T " + analysis.underlyingPlan.target.toFixed(2) +
            " (" + analysis.underlyingPlan.rewardRisk + "R)" : "")
        : "--";
      analysis.validatedAt = new Date(now).toISOString();
      item.optionAnalysis = analysis;
      return true;
    }

    item.signalStatus = "WAIT • " + (analysis.reason || "SETUP_NOT_CONFIRMED");
    item.selectedContract = "--";
    item.optionAnalysis = analysis;
    return false;
  }

  function isScannerDisplayVisible(body) {
    if (!body) return false;
    for (let node = body; node; node = node.parentElement) {
      if (node.hidden) return false;
      if (String(node.tagName || "").toUpperCase() === "DETAILS" && !node.open) return false;
    }
    return true;
  }

  function renderSignalAudit() {
    const body = root.document?.getElementById("multiIndexSignalAuditRows");
    if (!body) return false;
    const events = root.MultiIndexPaperTrading?.getSignalAudit?.() || [];
    body.replaceChildren();
    const recent = events.slice(-20).reverse();
    if (!recent.length) {
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 5;
      cell.textContent = "No validated candidate or blocked-setup events recorded on this device yet.";
      cell.style.cssText = "padding:9px;text-align:center;color:#9eb6ce";
      row.appendChild(cell);
      body.appendChild(row);
      return true;
    }
    for (const event of recent) {
      const row = document.createElement("tr");
      const timestamp = Date.parse(event.at || "");
      const values = [
        Number.isFinite(timestamp)
          ? new Date(timestamp).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
          : "--",
        event.index || "--",
        (event.optionType || "--") + " • " + (event.interval ? event.interval + "m" : "--"),
        event.event || "--",
        event.reason || "--"
      ];
      for (const value of values) {
        const cell = document.createElement("td");
        cell.textContent = String(value);
        cell.style.cssText = "padding:6px;border-top:1px solid #294563;vertical-align:top";
        row.appendChild(cell);
      }
      body.appendChild(row);
    }
    return true;
  }

  function render(results, scanAt, stage = "LAST SCAN", force = false) {
    lastRenderedResults = results;
    lastRenderedAt = scanAt instanceof Date && Number.isFinite(scanAt.getTime()) ? scanAt : new Date();
    lastRenderedStage = String(stage || "LAST SCAN");
    renderSignalAudit();

    const body = document.getElementById("multiIndexScanRows");
    // The 60-feed scan continues in the background, but rebuilding 60 table
    // rows is unnecessary while the diagnostics accordion or its tab is hidden.
    if (!isScannerDisplayVisible(body)) return;

    const now = Date.now();
    const urgent = stage === "LAST SCAN" || /RATE LIMITED|SCAN ERROR|SCAN FAILED/.test(String(stage));
    if (!force && !urgent && now - lastDomRenderAt < 750) {
      if (!renderTimer) {
        renderTimer = setTimeout(() => {
          renderTimer = null;
          render(lastRenderedResults, lastRenderedAt, lastRenderedStage, true);
        }, Math.max(0, 750 - (now - lastDomRenderAt)));
      }
      return;
    }
    if (renderTimer) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
    lastDomRenderAt = now;

    const historicalMode = String(stage).startsWith("HISTORICAL");
    const lastCompleteSnapshotMode = String(stage).includes("LAST COMPLETE SNAPSHOT");
    const status = document.getElementById("multiIndexScanStatus");
    const summary = document.getElementById("multiIndexScanSummary");
    const coverageStatus = document.getElementById("indexCoverageStatus");
    const scannerNote = document.getElementById("multiIndexScannerNote");
    if (scannerNote) {
      scannerNote.textContent = historicalMode
        ? "HISTORICAL REVIEW ONLY: completed Upstox candles are used to show past technical bias. Option-chain, futures confirmation and breadth are not queried; CE/PE signals, paper entries and trade alerts are disabled."
        : "BUY CE / BUY PE appears only after completed-candle breakout/retest, required higher-timeframe alignment, fresh verified data, liquid option, risk below 1% and minimum 1.5R. Futures volume, weighted breadth and two-expiry direction contribute to a 2/4 confirmation score; explicit opposing evidence and stale/sparse feeds still block. Short-timeframe signals do not wait for unrelated 60m/120m/240m feeds. Paper signals only; no broker orders.";
    }
    if (status) {
      status.textContent = stage === "LAST SCAN"
        ? "LAST SCAN: " + scanAt.toLocaleTimeString()
        : stage;
    }
    if (coverageStatus && historicalMode) coverageStatus.textContent = "HISTORICAL REVIEW • NOT LIVE";
    if (summary) {
      const ready = results.filter(item => ["BULLISH BIAS", "BEARISH BIAS", "SIDEWAYS / MIXED"].includes(item.status)).length;
      const bull = results.filter(item => item.status === "BULLISH BIAS").length;
      const bear = results.filter(item => item.status === "BEARISH BIAS").length;
      if (historicalMode) {
        const fiveMinuteTimes = results.filter(item => item.interval === 5 && item.lastCandleAt)
          .map(item => Date.parse(item.lastCandleAt)).filter(Number.isFinite);
        const latestLabel = fiveMinuteTimes.length
          ? " • 5-MIN AS OF " + new Date(Math.min(...fiveMinuteTimes)).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })
          : "";
        summary.textContent = ready + "/60 historical feeds reviewed • " + bull + " bullish bias • " +
          bear + " bearish bias" + latestLabel +
          " • OPTIONS / FUTURES / BREADTH NOT CHECKED • NO CE/PE SIGNALS";
      } else {
        const optionChecksCompleted = INDEXES.filter(index => {
          const row = results.find(item => item.index === index);
          return row && row.optionStatus && row.optionStatus !== "CHECKING" && row.optionStatus !== "REFRESHING";
        }).length;
        const optionPairs = INDEXES.filter(index => {
          const row = results.find(item => item.index === index);
          return row && String(row.optionStatus || "").includes("TWO EXPIRY RESPONSES RECEIVED");
        }).length;
        const singleOptions = INDEXES.filter(index => {
          const row = results.find(item => item.index === index);
          return row && String(row.optionStatus || "").includes("SINGLE EXPIRY");
        }).length;
        const futuresChecksCompleted = INDEXES.filter(index => {
          const row = results.find(item => item.index === index);
          return row && row.futuresStatus && row.futuresStatus !== "CHECKING" && row.futuresStatus !== "REFRESHING";
        }).length;
        const futuresDataResponses = INDEXES.filter(index => {
          const row = results.find(item => item.index === index);
          return row && row.futuresDataReceived === true;
        }).length;
        const futuresFeeds = INDEXES.filter(index =>
          results.some(row => row.index === index &&
            /FUTURES VWAP READY|VWAP CONFIRM|FUTURES DIRECTION CONFLICT|FUTURES VOLUME BELOW AVERAGE|FUTURES RELATIVE VOLUME NOT READY/.test(String(row.futuresStatus || "")))
        ).length;
        const futuresConfirms = countDirectionalFutureConfirmations(results);
        const breadthReadiness = summarizeBreadthReadiness(results);
        const candidates = countGatedSetups(results);
        const optionSummary = optionChecksCompleted < 6
          ? " • OPTIONS CHECKING " + optionChecksCompleted + "/6"
          : " • " + optionPairs + "/6 two-expiry responses received" +
            (singleOptions ? " • " + singleOptions + "/6 single-expiry locked" : "");
        const futuresSummary = futuresChecksCompleted < 6
          ? " • FUTURES CHECKING " + futuresChecksCompleted + "/6"
          : " • " + futuresDataResponses + "/6 futures candle responses • " +
            futuresFeeds + "/6 futures volume/VWAP data ready • " + futuresConfirms +
            "/6 directional VWAP confirmations";
        const breadthSummary = " • BREADTH " + breadthReadiness.weightedReady +
          "/4 WEIGHTED DATA READY • " + breadthReadiness.unweightedMonitoring +
          "/2 UNWEIGHTED MONITORING" +
          (breadthReadiness.unavailable
            ? " • " + breadthReadiness.unavailable + " UNAVAILABLE" : "") +
          (breadthReadiness.checked < 6
            ? " • CHECKED " + breadthReadiness.checked + "/6" : "");
        const bankexDiagnostic = results.find(item =>
          item.index === "BANKEX" && item.interval === 5
        )?.futuresDiagnostics;
        summary.textContent = (lastCompleteSnapshotMode ? "LAST COMPLETE SNAPSHOT • " : "") +
          ready + "/60 timeframes with valid technical bias • " + bull + " bullish bias • " +
          bear + " bearish bias" + optionSummary + futuresSummary + breadthSummary +
          (bankexDiagnostic ? " • " + bankexDiagnostic : "") +
          " • " + candidates + " confirmed CE/PE signals across timeframes" +
          (lastCompleteSnapshotMode ? " • NEW SIGNALS PAUSED UNTIL REFRESH COMPLETES" : "");
      }
    }
    const coverageFields = {
      NIFTY: ["coverageNiftyPrice", "coverageNiftyState"],
      BANKNIFTY: ["coverageBankniftyPrice", "coverageBankniftyState"],
      FINNIFTY: ["coverageFinniftyPrice", "coverageFinniftyState"],
      MIDCPNIFTY: ["coverageMidcpniftyPrice", "coverageMidcpniftyState"],
      SENSEX: ["coverageSensexPrice", "coverageSensexState"],
      BANKEX: ["coverageBankexPrice", "coverageBankexState"]
    };
    for (const [index, ids] of Object.entries(coverageFields)) {
      const priceNode = document.getElementById(ids[0]);
      const stateNode = document.getElementById(ids[1]);
      const fiveMinute = results.find(item => item.index === index && item.interval === 5);
      const valid = fiveMinute &&
        ["BULLISH BIAS", "BEARISH BIAS", "SIDEWAYS / MIXED"].includes(fiveMinute.status) &&
        Number.isFinite(Number(fiveMinute.close));
      if (priceNode) priceNode.textContent = valid
        ? Number(fiveMinute.close).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : "--";
      if (stateNode) stateNode.textContent = valid
        ? (historicalMode ? "HISTORICAL 5-MIN • " : "OFFICIAL 5-MIN • ") + fiveMinute.status
        : (fiveMinute?.reason || fiveMinute?.status || "WAITING FOR 5-MINUTE CANDLES");
    }
    if (!body) return;
    body.replaceChildren();
    for (const item of results) {
      const tr = document.createElement("tr");
      const candleDetails = item.candleCount == null ? (item.reason || "WAIT") :
        item.candleCount + " cash-session candles" + (item.lastCandleAt
          ? " • " + new Date(item.lastCandleAt).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })
          : "") + (item.excludedSessionCandles
            ? " • " + item.excludedSessionCandles + " out-of-session excluded" : "") +
          (item.reason ? " • " + item.reason : "") +
          (item.biasDiagnostics ? " • BIAS CHECK " +
            "EMA20 " + (item.biasDiagnostics.closeAboveEma20 || item.biasDiagnostics.closeBelowEma20 ? "PASS" : "FAIL") +
            " / STACK " + (item.biasDiagnostics.ema20AboveEma50 || item.biasDiagnostics.ema20BelowEma50 ? "PASS" : "FAIL") +
            " / RSI " + (item.biasDiagnostics.rsiBullish || item.biasDiagnostics.rsiBearish ? "PASS" : "FAIL") +
            " / MACD " + (item.biasDiagnostics.macdBullish || item.biasDiagnostics.macdBearish ? "PASS" : "FAIL") +
            " / ADX " + (item.biasDiagnostics.adxTrend ? "PASS" : "FAIL") : "");
      const values = [
        item.index, item.interval + "m", item.status,
        item.rsi == null ? "--" : item.rsi.toFixed(1),
        item.close == null ? "--" : Number(item.close).toLocaleString("en-IN", { maximumFractionDigits: 2 }),
        candleDetails,
        item.optionStatus || "CHECKING",
        item.futuresStatus || "CHECKING",
        item.breadthStatus || "CHECKING",
        ["BUY CE", "BUY PE"].includes(item.signalStatus)
          ? (isFreshSignalCandidate(item, now) ? item.signalStatus : "WAIT • SIGNAL VALIDATION EXPIRED")
          : (item.signalStatus || "WAIT"),
        item.selectedContract || "--"
      ];
      for (const value of values) {
        const td = document.createElement("td");
        td.textContent = String(value);
        td.style.cssText = "padding:7px 6px;border-top:1px solid #294563;white-space:nowrap";
        tr.appendChild(td);
      }
      body.appendChild(tr);
    }
  }

  function makeLastCompleteLiveDisplay(reason) {
    return lastCompleteLiveResults.map(item => ({
      ...item,
      optionStatus: "LAST COMPLETE • " + (item.optionStatus || "--"),
      futuresStatus: "LAST COMPLETE • " + (item.futuresStatus || "--"),
      breadthStatus: "LAST COMPLETE • " + (item.breadthStatus || "--"),
      signalStatus: "WAIT • " + reason,
      selectedContract: "--"
    }));
  }

  async function refresh() {
    if (scannerMode !== "live" || !browserScanOwner) return;
    if (Date.now() < rateLimitCooldownUntil) {
      const until = new Date(rateLimitCooldownUntil).toLocaleTimeString();
      if (lastCompleteLiveResults.length === 60 && lastCompleteLiveScanAt) {
        const display = makeLastCompleteLiveDisplay("UPSTOX RATE LIMIT COOLDOWN • NEW SIGNALS PAUSED");
        render(display, lastCompleteLiveScanAt,
          "UPSTOX RATE LIMIT • WAIT UNTIL " + until + " • LAST COMPLETE SNAPSHOT");
        lastResults = lastCompleteLiveResults;
        lastScanAt = lastCompleteLiveScanAt;
      } else if (lastResults.length) {
        render(lastResults, lastScanAt || new Date(), "UPSTOX RATE LIMIT • WAIT UNTIL " + until);
      }
      const statusNode = document.getElementById("multiIndexScanStatus");
      if (statusNode) statusNode.textContent = "UPSTOX RATE LIMIT • WAIT UNTIL " + until;
      scheduleLiveRefresh(modeGeneration, Math.max(REFRESH_MS, rateLimitCooldownUntil - Date.now()));
      return;
    }
    if (running) return;
    running = true;
    const generation = modeGeneration;
    const isCurrent = () => scannerMode === "live" && browserScanOwner && modeGeneration === generation;
    const status = document.getElementById("multiIndexScanStatus");
    const scanStartedAt = new Date();
    const hasLastCompleteSnapshot = lastCompleteLiveResults.length === 60 && Boolean(lastCompleteLiveScanAt);
    let activeFuturesMap = new Map();
    const renderProgress = (rows, stage) => {
      if (hasLastCompleteSnapshot &&
          (restoredSnapshotPending || String(stage).includes("LAST COMPLETE SNAPSHOT"))) {
        const display = makeLastCompleteLiveDisplay(
          restoredSnapshotPending
            ? "SAVED SNAPSHOT • REVALIDATING LIVE FEEDS • NEW SIGNALS PAUSED"
            : "LAST COMPLETE SNAPSHOT • NEW SIGNALS PAUSED"
        );
        render(display, lastCompleteLiveScanAt, "LAST COMPLETE SNAPSHOT • " + stage);
      } else {
        render(rows, scanStartedAt, stage);
      }
      // Feed eligible rows to the paper manager as soon as their progressive
      // timeframe validation completes; do not wait for all 60 candle feeds.
      const futuresByIndex = [...activeFuturesMap.entries()].map(([index, data]) => ({
        index,
        status: data?.status || "FUTURES DATA NOT READY",
        receivedAt: data?.receivedAt || null,
        latestTime: data?.latestTime || null,
        vwapByCandle: Array.isArray(data?.vwapByCandle) ? data.vwapByCandle : []
      }));
      root.MultiIndexPaperTrading?.onScanProgress?.(rows, {
        stage, receivedAt: Date.now(), complete: false, historical: false,
        futuresByIndex
      });
    };
    let progressRows = null;
    const rateLimitState = { detected: false, retryAfterSeconds: null };
    const markRateLimit = item => {
      if (!item?.rateLimited) return;
      rateLimitState.detected = true;
      const seconds = Number(item.retryAfterSeconds);
      if (Number.isFinite(seconds) && seconds > 0) {
        rateLimitState.retryAfterSeconds = Math.max(rateLimitState.retryAfterSeconds || 0, seconds);
      }
    };
    const stopForRateLimit = rows => {
      const retryAt = applyRateLimitPause(rows, false, {
        rateLimited: true,
        retryAfterSeconds: rateLimitState.retryAfterSeconds
      });
      const label = "UPSTOX RATE LIMITED • PAUSED UNTIL " + retryAt.toLocaleTimeString();
      if (hasLastCompleteSnapshot) {
        lastResults = lastCompleteLiveResults;
        lastScanAt = lastCompleteLiveScanAt;
        const display = makeLastCompleteLiveDisplay("UPSTOX RATE LIMITED • NEW SIGNALS PAUSED");
        render(display, lastCompleteLiveScanAt, label + " • LAST COMPLETE SNAPSHOT");
      } else {
        const safeRows = rows.map(row => ({
          ...row,
          signalStatus: "WAIT • UPSTOX RATE LIMITED • REFRESH INCOMPLETE",
          selectedContract: "--",
          optionAnalysis: null
        }));
        lastResults = safeRows;
        lastScanAt = new Date();
        render(safeRows, lastScanAt, label);
      }
      if (status) status.textContent = "UPSTOX RATE LIMITED • NO FURTHER FEEDS REQUESTED";
    };

    try {
      if (status) status.textContent = "SCANNING 6 INDEXES × 10 TIMEFRAMES...";
      const scanOrder = [5, 1, 2, 3, 15, 30, 10, 60, 120, 240]
        .flatMap(interval => INDEXES.map(index => ({ index, interval })));
      const tasks = scanOrder.map(({ index, interval }) => async () => {
        if (rateLimitState.detected) return {
          index, interval, status: "PAUSED • RATE LIMITED",
          reason: "UPSTOX_RATE_LIMIT_CIRCUIT_BREAKER", skipped: true
        };
        const item = await fetchOne(index, interval).catch(error => ({
          index, interval, status: "DATA NOT READY",
          reason: String(error?.message || error).slice(0, 100)
        }));
        markRateLimit(item);
        return item;
      });
      let candleCompleted = 0;
      progressRows = INDEXES.flatMap(index => TIMEFRAMES.map(interval => ({
        index, interval, status: "FETCHING CANDLES",
        optionStatus: "CHECKING", futuresStatus: "CHECKING",
        breadthStatus: "CHECKING", signalStatus: "WAIT • VALIDATION PENDING",
        selectedContract: "--"
      })));
      renderProgress(progressRows, "LOADING SIX PRIMARY 5-MINUTE INDEX FEEDS TOGETHER");

      const recordCandleProgress = item => {
        const rowIndex = INDEXES.indexOf(item.index) * TIMEFRAMES.length + TIMEFRAMES.indexOf(item.interval);
        if (rowIndex >= 0) {
          const previous = progressRows[rowIndex] || {};
          progressRows[rowIndex] = {
            ...previous,
            ...item,
            optionStatus: previous.optionStatus || "CHECKING",
            futuresStatus: previous.futuresStatus || "CHECKING",
            breadthStatus: previous.breadthStatus || "CHECKING",
            signalStatus: previous.signalStatus || "WAIT • VALIDATION PENDING",
            selectedContract: "--"
          };
        }
        if (!item.skipped) candleCompleted++;
      };

      const primaryResults = await fetchPrimaryResults(tasks.slice(0, INDEXES.length));
      if (!isCurrent()) return;
      for (const item of primaryResults) {
        markRateLimit(item);
        item.overviewBatchReady = true;
        recordCandleProgress(item);
      }
      // Publish the complete six-index 5-minute batch now. Page 1 must not wait
      // for the other 54 background timeframes to finish.
      lastResults = progressRows;
      lastScanAt = scanStartedAt;
      const primaryReady = primaryResults.filter(item =>
        ["BULLISH BIAS", "BEARISH BIAS", "SIDEWAYS / MIXED"].includes(item.status)
      ).length;
      renderProgress(progressRows, "PRIMARY 5-MINUTE INDEX BATCH • " + primaryReady + "/6 READY");

      let results = INDEXES.flatMap(index => TIMEFRAMES.map(interval => {
        const primary = interval === 5
          ? primaryResults.find(item => item.index === index)
          : null;
        return primary || {
          index, interval, status: "FETCHING CANDLES",
          optionStatus: "CHECKING", futuresStatus: "CHECKING",
          breadthStatus: "CHECKING", signalStatus: "WAIT • VALIDATION PENDING",
          selectedContract: "--"
        };
      }));
      if (rateLimitState.detected || primaryResults.some(item => item.rateLimited)) {
        stopForRateLimit(results);
        return;
      }
      for (const item of results) {
        item.optionStatus = "CHECKING";
        item.futuresStatus = "CHECKING";
        item.breadthStatus = "CHECKING";
        item.signalStatus = "WAIT • VALIDATION PENDING";
        item.selectedContract = "--";
      }
      renderProgress(results, "PRIMARY 5-MINUTE FEEDS READY • STARTING VALIDATION");

      let optionsCompleted = 0;
      const optionStatuses = await runPool(INDEXES.map(index => async () => {
        if (rateLimitState.detected) return {
          index, status: "PAUSED • UPSTOX RATE LIMIT", chains: [], skipped: true
        };
        const fiveMinute = results.find(item => item.index === index && item.interval === 5);
        const validSpot = fiveMinute && ["BULLISH BIAS", "BEARISH BIAS", "SIDEWAYS / MIXED"].includes(fiveMinute.status)
          ? fiveMinute.close : null;
        try {
          const optionResult = await fetchOptionStatus(index, validSpot);
          markRateLimit(optionResult);
          return { index, ...optionResult };
        } catch (error) {
          return { index, status: "OPTIONS NOT READY • " + String(error?.message || error).slice(0, 80), chains: [] };
        }
      }), 3, result => {
        if (!isCurrent()) return;
        if (!result.skipped) optionsCompleted++;
        for (const item of results) {
          if (item.index === result.index) item.optionStatus = result.status;
        }
        renderProgress(results, "OPTION CHAINS • " + optionsCompleted + "/6");
      });
      if (!isCurrent()) return;
      if (rateLimitState.detected || optionStatuses.some(item => item.rateLimited)) {
        stopForRateLimit(results);
        return;
      }
      const optionMap = new Map(optionStatuses.map(item => [item.index, item]));

      let futuresCompleted = 0;
      const futuresStatuses = await runPool(INDEXES.map(index => async () => {
        if (rateLimitState.detected) return {
          index, status: "PAUSED • UPSTOX RATE LIMIT", skipped: true
        };
        const fiveMinute = results.find(item => item.index === index && item.interval === 5);
        try {
          const futureResult = await fetchFutureConfirmation(index, fiveMinute?.close);
          markRateLimit(futureResult);
          return { index, ...futureResult };
        } catch (error) {
          return { index, status: "FUTURES DATA NOT READY • " + String(error?.message || error).slice(0, 80) };
        }
      }), 3, result => {
        if (!isCurrent()) return;
        if (!result.skipped) futuresCompleted++;
        for (const item of results) {
          if (item.index === result.index) {
            item.futuresStatus = result.status;
            item.futuresDataReceived = result.dataResponseReceived === true;
            item.futuresDiagnostics = typeof result.diagnosticsText === "string"
              ? result.diagnosticsText : null;
          }
        }
        renderProgress(results, "FUTURES VWAP • " + futuresCompleted + "/6");
      });
      if (!isCurrent()) return;
      if (rateLimitState.detected || futuresStatuses.some(item => item.rateLimited)) {
        stopForRateLimit(results);
        return;
      }
      const futuresMap = new Map(futuresStatuses.map(item => [item.index, item]));
      activeFuturesMap = futuresMap;

      let breadthCompleted = 0;
      const breadthStatuses = await runPool(INDEXES.map(index => async () => {
        if (rateLimitState.detected) return {
          index, valid: false, status: "BREADTH RATE LIMITED • SIGNAL LOCKED",
          reason: "UPSTOX_RATE_LIMIT_CIRCUIT_BREAKER", skipped: true
        };
        const breadthResult = await fetchBreadth(index);
        markRateLimit(breadthResult);
        return { index, ...breadthResult };
      }), 3, result => {
        if (!isCurrent()) return;
        if (!result.skipped) breadthCompleted++;
        for (const item of results) {
          if (item.index === result.index) applyBreadthSnapshot(item, result);
        }
        renderProgress(results, "MARKET BREADTH • " + breadthCompleted + "/6");
      });
      if (!isCurrent()) return;
      if (rateLimitState.detected || breadthStatuses.some(item => item.rateLimited)) {
        stopForRateLimit(results);
        return;
      }
      const breadthMap = new Map(breadthStatuses.map(item => [item.index, item]));
      applyValidationToProgressRows(progressRows, optionMap, futuresMap, breadthMap);
      lastResults = progressRows;
      lastScanAt = scanStartedAt;
      renderProgress(progressRows, "VALIDATION COMPLETE • BACKGROUND CANDLE FEEDS 6/60");

      const paperCandidateNotifications = new Set();
      const secondaryResults = await runPool(tasks.slice(INDEXES.length), CONCURRENCY, item => {
        if (!isCurrent()) return;
        recordCandleProgress(item);
        const readySignals = [];
        for (const candidate of progressRows) {
          if (candidate.index !== item.index) continue;
          const ready = applyCandidateAnalysis(candidate, progressRows, optionMap, futuresMap, breadthMap);
          if (ready) readySignals.push(candidate.signalStatus);
        }
        const stage = readySignals.length
          ? "EARLY TIMEFRAME SIGNALS AVAILABLE • " + readySignals.join(" / ") + " • " + candleCompleted + "/60 FEEDS"
          : "BACKGROUND CANDLE FEEDS • " + candleCompleted + "/60";
        if (readySignals.length) {
          publishPaperCandidateProgress(progressRows, paperCandidateNotifications, stage);
        }
        lastResults = progressRows;
        lastScanAt = scanStartedAt;
        renderProgress(progressRows, stage);
      });
      if (!isCurrent()) return;
      if (rateLimitState.detected || secondaryResults.some(item => item.rateLimited)) {
        stopForRateLimit(progressRows);
        return;
      }

      const orderedResults = [...primaryResults, ...secondaryResults];
      results = INDEXES.flatMap(index => TIMEFRAMES.map(interval =>
        orderedResults.find(item => item.index === index && item.interval === interval) ||
        { index, interval, status: "DATA NOT READY", reason: "FEED_NOT_RETURNED" }
      ));
      for (const item of results) {
        const optionData = optionMap.get(item.index) || { status: "OPTIONS NOT READY" };
        const breadthData = breadthMap.get(item.index) || {
          valid: false, status: "BREADTH NOT READY", reason: "BREADTH_FEED_UNAVAILABLE"
        };
        const futuresData = futuresMap.get(item.index) || {};
        item.optionStatus = optionData.status;
        item.futuresStatus = futuresData.status || "FUTURES DATA NOT READY";
        item.futuresDataReceived = futuresData.dataResponseReceived === true;
        item.futuresDiagnostics = typeof futuresData.diagnosticsText === "string"
          ? futuresData.diagnosticsText : null;
        applyBreadthSnapshot(item, breadthData);
        item.signalStatus = "WAIT • VALIDATION PENDING";
        item.selectedContract = "--";
      }
      renderProgress(results, "ALL CANDLE FEEDS + VALIDATION SNAPSHOTS READY");

      for (const item of results) {
        applyCandidateAnalysis(item, results, optionMap, futuresMap, breadthMap);
      }
      if (!isCurrent()) return;
      lastResults = results;
      lastScanAt = new Date();
      lastCompleteLiveResults = results;
      lastCompleteLiveScanAt = lastScanAt;
      restoredSnapshotPending = false;
      persistLastCompleteLiveSnapshot(results, lastScanAt);
      render(results, lastScanAt, "LAST SCAN");
      root.MultiIndexPaperTrading?.onScanProgress?.(results, {
        stage: "LAST SCAN", receivedAt: Date.now(), complete: true, historical: false
      });
      void publishBrowserScanSnapshot(results, scanStartedAt, lastScanAt);
    } catch (error) {
      if (isCurrent()) {
        const message = String(error?.message || error).slice(0, 90);
        if (hasLastCompleteSnapshot) {
          lastResults = lastCompleteLiveResults;
          lastScanAt = lastCompleteLiveScanAt;
          const display = makeLastCompleteLiveDisplay("SCAN ERROR • NEW SIGNALS PAUSED");
          render(display, lastCompleteLiveScanAt, "SCAN ERROR • " + message + " • LAST COMPLETE SNAPSHOT");
        } else {
          const hasPrimaryOverview = Array.isArray(progressRows) &&
            INDEXES.every(index => progressRows.some(row =>
              row?.index === index && Number(row.interval) === 5 && row.overviewBatchReady === true
            ));
          lastResults = hasPrimaryOverview ? progressRows : makeUnavailableRows("SCAN_REFRESH_FAILED");
          lastScanAt = new Date();
          render(lastResults, lastScanAt, "SCAN ERROR • " + message);
        }
        if (status) status.textContent = "SCAN ERROR • " + message;
      }
    } finally {
      running = false;
      if (scannerMode === "live" && browserScanOwner && !timer) {
        // A mode transition can invalidate the scan that was already running.
        // Schedule from the current generation so the scanner cannot be left idle.
        const activeGeneration = modeGeneration;
        scheduleLiveRefresh(activeGeneration, Math.max(1000,
          rateLimitCooldownUntil > Date.now()
            ? rateLimitCooldownUntil - Date.now()
            : modeGeneration === generation ? REFRESH_MS : 1000
        ));
      }
      if (scannerMode === "historical" && historicalRefreshPending) {
        historicalRefreshPending = false;
        refreshHistorical();
      }
    }
  }

  async function refreshHistorical() {
    if (scannerMode !== "historical") return;
    if (Date.now() < rateLimitCooldownUntil) {
      const until = new Date(rateLimitCooldownUntil).toLocaleTimeString();
      const statusNode = document.getElementById("multiIndexScanStatus");
      if (statusNode) statusNode.textContent = "UPSTOX RATE LIMIT • HISTORICAL REVIEW PAUSED UNTIL " + until;
      if (lastResults.length) render(lastResults, lastScanAt || new Date(),
        "UPSTOX RATE LIMIT • WAIT UNTIL " + until);
      return;
    }
    if (running) { historicalRefreshPending = true; return; }
    running = true;
    historicalRefreshPending = false;
    const generation = modeGeneration;
    const isCurrent = () => scannerMode === "historical" && modeGeneration === generation;
    const status = document.getElementById("multiIndexScanStatus");
    try {
      if (status) status.textContent = "HISTORICAL REVIEW • FETCHING 60 TIMEFRAMES...";
      const rateLimitState = { detected: false };
      const scanOrder = [5, 1, 2, 3, 10, 15, 30, 60, 120, 240]
        .flatMap(interval => INDEXES.map(index => ({ index, interval })));
      const tasks = scanOrder.map(({ index, interval }) => async () => {
        if (rateLimitState.detected) return {
          index, interval, status: "PAUSED • RATE LIMITED",
          reason: "UPSTOX_RATE_LIMIT_CIRCUIT_BREAKER"
        };
        const item = await fetchOne(index, interval, { historical: true }).catch(error => ({
          index, interval, status: "DATA NOT READY",
          reason: String(error?.message || error).slice(0, 100)
        }));
        if (item.rateLimited) rateLimitState.detected = true;
        return item;
      });
      const progressRows = INDEXES.flatMap(index => TIMEFRAMES.map(interval => ({
        index, interval, status: "FETCHING HISTORICAL CANDLES",
        optionStatus: "NOT QUERIED • HISTORICAL MODE",
        futuresStatus: "NOT QUERIED • HISTORICAL MODE",
        breadthStatus: "NOT QUERIED • HISTORICAL MODE",
        signalStatus: "HISTORICAL ONLY • NO SIGNAL",
        selectedContract: "--"
      })));
      lastResults = progressRows;
      lastScanAt = new Date();
      render(progressRows, lastScanAt, "HISTORICAL REVIEW • CANDLES 0/60");
      let completed = 0;
      const recordHistoricalProgress = item => {
        const rowIndex = INDEXES.indexOf(item.index) * TIMEFRAMES.length + TIMEFRAMES.indexOf(item.interval);
        if (rowIndex >= 0) progressRows[rowIndex] = {
          ...item,
          overviewBatchReady: Number(item.interval) === 5,
          optionStatus: "NOT QUERIED • HISTORICAL MODE",
          futuresStatus: "NOT QUERIED • HISTORICAL MODE",
          breadthStatus: "NOT QUERIED • HISTORICAL MODE",
          signalStatus: "HISTORICAL ONLY • NO SIGNAL",
          selectedContract: "--"
        };
        completed++;
      };

      // Market-closed and market-status-unknown modes must also load all six
      // primary 5-minute history feeds as one visible batch. These remain
      // explicitly historical and cannot create live signals or paper entries.
      const primaryResults = await fetchPrimaryResults(tasks.slice(0, INDEXES.length));
      if (!isCurrent()) return;
      for (const item of primaryResults) {
        item.overviewBatchReady = true;
        recordHistoricalProgress(item);
      }
      lastResults = progressRows;
      const primaryReviewed = primaryResults.filter(item =>
        ["BULLISH BIAS", "BEARISH BIAS", "SIDEWAYS / MIXED"].includes(item.status)
      ).length;
      render(progressRows, lastScanAt, "HISTORICAL PRIMARY 5-MIN BATCH • " + primaryReviewed + "/6 REVIEWED");

      // The remaining historical timeframes continue in the background, with
      // bounded concurrency and Worker-side Upstox request pacing.
      const secondaryResults = await runPool(tasks.slice(INDEXES.length), CONCURRENCY, item => {
        if (!isCurrent()) return;
        recordHistoricalProgress(item);
        lastResults = progressRows;
        render(progressRows, lastScanAt, "HISTORICAL REVIEW • CANDLES " + completed + "/60");
      });
      if (!isCurrent()) return;
      const orderedResults = [...primaryResults, ...secondaryResults];
      const results = INDEXES.flatMap(index => TIMEFRAMES.map(interval =>
        orderedResults.find(item => item.index === index && item.interval === interval) ||
        { index, interval, status: "DATA NOT READY", reason: "FEED_NOT_RETURNED" }
      ));
      if (rateLimitState.detected || results.some(item => item.rateLimited)) {
        const retryAt = applyRateLimitPause(results, true);
        lastResults = results;
        lastScanAt = new Date();
        render(results, lastScanAt, "HISTORICAL RATE LIMITED • PAUSED UNTIL " + retryAt.toLocaleTimeString());
        if (status) status.textContent = "UPSTOX RATE LIMITED • HISTORICAL FEED REQUESTS PAUSED";
        return;
      }
      for (const item of results) {
        item.optionStatus = "NOT QUERIED • HISTORICAL MODE";
        item.futuresStatus = "NOT QUERIED • HISTORICAL MODE";
        item.breadthStatus = "NOT QUERIED • HISTORICAL MODE";
        item.signalStatus = "HISTORICAL ONLY • NO SIGNAL";
        item.selectedContract = "--";
        delete item.optionAnalysis;
      }
      lastResults = results;
      lastScanAt = new Date();
      render(results, lastScanAt, "HISTORICAL REVIEW • " + lastScanAt.toLocaleTimeString());
    } catch (error) {
      if (isCurrent()) {
        lastResults = makeUnavailableRows("HISTORICAL_REVIEW_FAILED").map(item => ({
          ...item,
          optionStatus: "NOT QUERIED • HISTORICAL MODE",
          futuresStatus: "NOT QUERIED • HISTORICAL MODE",
          breadthStatus: "NOT QUERIED • HISTORICAL MODE",
          signalStatus: "HISTORICAL ONLY • NO SIGNAL",
          selectedContract: "--"
        }));
        lastScanAt = new Date();
        render(lastResults, lastScanAt, "HISTORICAL REVIEW • DATA UNAVAILABLE");
        if (status) status.textContent = "HISTORICAL REVIEW • " + String(error?.message || error).slice(0, 80);
      }
    } finally {
      running = false;
      if (scannerMode === "historical" && historicalRefreshPending) {
        historicalRefreshPending = false;
        refreshHistorical();
      }
    }
  }

  function start() {
    // Tab-focus recovery can call start while the existing 60-feed scan is
    // still running and before its next timer is installed. Do not bump the
    // generation or invalidate that in-flight scan.
    if (scannerMode === "live" && (running || timer)) {
      startBrowserScanHeartbeat();
      return;
    }
    if (historicalTimer) { clearInterval(historicalTimer); historicalTimer = null; }
    if (timer) clearTimeout(timer);
    timer = null;
    scannerMode = "live";
    modeGeneration++;
    historicalRefreshPending = false;
    startBrowserScanHeartbeat();
    // The heartbeat grants the single-device scanner lease; only its owner
    // begins the 60-feed scan. Other devices use the shared saved snapshot.
  }

  function startHistorical() {
    stopBrowserScanHeartbeat();
    if (scannerMode === "historical" && historicalTimer) return;
    if (timer) { clearTimeout(timer); timer = null; }
    if (historicalTimer) clearInterval(historicalTimer);
    scannerMode = "historical";
    modeGeneration++;
    historicalRefreshPending = true;
    refreshHistorical();
    historicalTimer = setInterval(refreshHistorical, 15 * 60 * 1000);
  }

  function stop() {
    stopBrowserScanHeartbeat();
    if (timer) clearTimeout(timer);
    if (historicalTimer) clearInterval(historicalTimer);
    if (renderTimer) clearTimeout(renderTimer);
    renderTimer = null;
    timer = null;
    historicalTimer = null;
    scannerMode = "idle";
    modeGeneration++;
    historicalRefreshPending = false;
  }

  function renderLatest() {
    if (!Array.isArray(lastRenderedResults) || !lastRenderedAt) return false;
    render(lastRenderedResults, lastRenderedAt, lastRenderedStage, true);
    return true;
  }

  root.MultiIndexScanner = Object.freeze({
    start, startHistorical, stop, refresh, refreshHistorical, renderLatest, warmOverview, fetchOne, fetchOptionStatus, fetchFutureConfirmation, fetchBreadth, evaluateFutureVwap,
    futureStatusForSide, countDirectionalFutureConfirmations, formatFutureQualityStatus,
    formatBreadthStatus, applyBreadthSnapshot, summarizeBreadthReadiness,
    hasExplicitlyMissingCurrentSessionFutures,
    isScannerDisplayVisible, renderSignalAudit,
    publishPaperCandidateProgress,
    getResults: () => lastResults, getLastScanAt: () => lastScanAt, getMode: () => scannerMode,
    analyzeCandles: biasFromCandles, isRegularCashSessionCandle, isFreshCandleRow,
    evaluateMultiTimeframeAlignment, applyCandidateAnalysis, isFreshSignalCandidate,
    classifyOptionExpiry, formatOptionExpiryCoverage,
    makeUnavailableRows, countGatedSetups, formatCandleFailure,
    applyValidationToProgressRows,
    isUpstoxRateLimited
  });
})(typeof window !== "undefined" ? window : globalThis);
