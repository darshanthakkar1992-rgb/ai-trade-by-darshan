"use strict";

(function (root) {
  const INDEXES = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"];
  const TIMEFRAMES = [1, 2, 3, 5, 10, 15, 30, 60, 120, 240];
  const API = "https://ai-trade-by-darshan-server.darshanthakkar1992.workers.dev";
  const REFRESH_MS = 5 * 60 * 1000;
  const CONCURRENCY = 8;

  // Prevent one slow broker/Worker request from freezing the entire 60-feed scan.
  async function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }
  let timer = null;
  let running = false;
  let lastResults = [];
  let lastScanAt = null;

  function biasFromCandles(rawCandles, interval) {
    const now = Date.now();
    const bars = rawCandles.map(row => ({
      timestamp: row[0],
      open: Number(row[1]), high: Number(row[2]),
      low: Number(row[3]), close: Number(row[4]),
      volume: Number(row[5]) || 0
    })).filter(bar => {
      const time = Date.parse(bar.timestamp);
      return Number.isFinite(time) && time + Number(interval) * 60000 <= now &&
        [bar.open, bar.high, bar.low, bar.close].every(value => Number.isFinite(value) && value > 0) &&
        bar.high >= Math.max(bar.open, bar.close) &&
        bar.low <= Math.min(bar.open, bar.close) && bar.high >= bar.low;
    });
    if (bars.length < 60) return { bias: "DATA NOT READY", rsi: null, close: null, count: bars.length };
    const latestBarTime = Date.parse(bars[bars.length - 1].timestamp);
    const maxAgeMs = Math.max(10, Number(interval) * 2) * 60000;
    if (!Number.isFinite(latestBarTime) || now - latestBarTime > maxAgeMs || latestBarTime > now + 30000) {
      return { bias: "STALE DATA", rsi: null, close: bars[bars.length - 1].close, count: bars.length };
    }
    const closes = bars.map(bar => bar.close);
    const e20 = root.MarketMath?.ema(closes, 20);
    const e50 = root.MarketMath?.ema(closes, 50);
    const rsi = root.MarketMath?.rsi(closes, 14);
    const macd = root.MarketMath?.macd(closes);
    const adx = root.MarketMath?.adx(bars, 14);
    if (![e20, e50, rsi, adx].every(Number.isFinite) || !macd || !Number.isFinite(macd.hist)) {
      return { bias: "DATA NOT READY", rsi: null, close: closes.at(-1), count: bars.length };
    }
    const close = closes.at(-1);
    const bullish = close > e20 && e20 > e50 && rsi >= 52 && macd.hist > 0 && adx >= 15;
    const bearish = close < e20 && e20 < e50 && rsi <= 48 && macd.hist < 0 && adx >= 15;
    return {
      bias: bullish ? "BULLISH BIAS" : bearish ? "BEARISH BIAS" : "SIDEWAYS / MIXED",
      rsi: Number(rsi.toFixed(1)), close, count: bars.length
    };
  }

  async function fetchOne(index, interval) {
    const query = new URLSearchParams({ index, interval: String(interval) });
    const response = await fetchWithTimeout(API + "/api/index-candles?" + query.toString(), { cache: "no-store" });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload?.ok !== true || payload.provider !== "UPSTOX" ||
        payload.index !== index || Number(payload.interval) !== interval ||
        !Array.isArray(payload.data?.data?.candles)) {
      return { index, interval, status: "DATA NOT READY", reason: payload.error || "FEED_UNAVAILABLE" };
    }
    const validation = root.MultiMarketConfig?.validateCandleSnapshot(payload, payload.instrumentKey, interval);
    if (!validation?.valid) {
      return { index, interval, status: "DATA NOT READY", reason: validation?.reason || "VALIDATION_FAILED" };
    }
    const result = biasFromCandles(payload.data.data.candles, interval);
    return {
      index, interval, status: result.bias, rsi: result.rsi, close: result.close,
      candleCount: result.count, candles: payload.data.data.candles, instrumentKey: payload.instrumentKey,
      receivedAt: payload.receivedAt, reason: null
    };
  }

  function evaluateFutureVwap(rawCandles, now = Date.now()) {
    if (!Array.isArray(rawCandles)) return { status: "FUTURES DATA NOT READY" };
    const dateFormatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
    });
    const today = dateFormatter.format(new Date(now));
    const sessionStart = Date.parse(today + "T09:15:00+05:30");
    const sessionEnd = Date.parse(today + "T15:30:00+05:30");
    const completed = rawCandles.map(row => {
      const time = Date.parse(row?.[0]);
      const open = Number(row?.[1]), high = Number(row?.[2]);
      const low = Number(row?.[3]), close = Number(row?.[4]);
      const volume = Number(row?.[5]);
      return { time, open, high, low, close, volume };
    }).filter(bar =>
      Number.isFinite(bar.time) && bar.time >= sessionStart && bar.time < sessionEnd &&
      bar.time + 5 * 60000 <= now &&
      [bar.open, bar.high, bar.low, bar.close].every(value => Number.isFinite(value) && value > 0) &&
      bar.high >= Math.max(bar.open, bar.close) &&
      bar.low <= Math.min(bar.open, bar.close) &&
      bar.high >= bar.low && Number.isFinite(bar.volume) && bar.volume >= 0
    ).sort((a, b) => a.time - b.time);

    if (!completed.length) return { status: "FUTURES VOLUME NOT READY" };
    const latest = completed[completed.length - 1];
    if (now - latest.time > 10 * 60000 || latest.time > now + 30000) {
      return { status: "FUTURES DATA STALE" };
    }

    const minutesIntoSession = Math.max(0, Math.min(375 * 60000, now - sessionStart));
    const expectedBars = Math.min(75, Math.max(0, Math.floor((minutesIntoSession - 5 * 60000) / (5 * 60000)) + 1));
    const positive = completed.filter(bar => bar.volume > 0);
    const minimumPositiveBars = Math.max(10, Math.ceil(expectedBars * 0.5));
    const density = expectedBars > 0 ? positive.length / expectedBars : 0;
    if (positive.length < minimumPositiveBars || density < 0.5) {
      return { status: "FUTURES VOLUME NOT READY", positiveBars: positive.length, expectedBars };
    }

    let totalVolume = 0;
    let totalPriceVolume = 0;
    for (const bar of positive) {
      totalVolume += bar.volume;
      totalPriceVolume += ((bar.high + bar.low + bar.close) / 3) * bar.volume;
    }
    if (!Number.isFinite(totalVolume) || totalVolume <= 0) {
      return { status: "FUTURES VOLUME NOT READY" };
    }
    return {
      status: "READY",
      vwap: totalPriceVolume / totalVolume,
      futureClose: latest.close,
      latestTime: latest.time,
      positiveBars: positive.length,
      expectedBars,
      density
    };
  }

  async function fetchFutureConfirmation(index, expectedSpot, spotBias) {
    if (!Number.isFinite(expectedSpot) || expectedSpot <= 0 || !spotBias) return "SPOT DATA NOT READY";
    const query = new URLSearchParams({ index, interval: "5" });
    const response = await fetchWithTimeout(API + "/api/index-futures-candles?" + query.toString(), { cache: "no-store" });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload?.ok !== true || payload.provider !== "UPSTOX" ||
        payload.index !== index || Number(payload.interval) !== 5 ||
        !Array.isArray(payload.data?.data?.candles)) return "FUTURES DATA NOT READY";
    const receivedAt = Date.parse(payload.receivedAt || "");
    if (!Number.isFinite(receivedAt) || Date.now() - receivedAt > 120000 || receivedAt - Date.now() > 30000) return "FUTURES DATA STALE";
    const quality = evaluateFutureVwap(payload.data.data.candles, Date.now());
    if (quality.status !== "READY") return quality.status;
    if (spotBias === "BULLISH BIAS") return quality.futureClose > quality.vwap ? "BULLISH VWAP CONFIRM" : "FUTURES DIRECTION CONFLICT";
    if (spotBias === "BEARISH BIAS") return quality.futureClose < quality.vwap ? "BEARISH VWAP CONFIRM" : "FUTURES DIRECTION CONFLICT";
    return "NO CLEAR SPOT TREND";
  }

  async function fetchBreadth(index) {
    try {
      const response = await fetchWithTimeout(API + "/api/index-breadth?index=" + encodeURIComponent(index), { cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload?.ok !== true || payload.provider !== "UPSTOX" ||
          payload.index !== index ||
          !["WEIGHTED_CONSTITUENT", "UNWEIGHTED_ADVANCE_DECLINE"].includes(payload.mode) ||
          !Array.isArray(payload.constituents) || !Array.isArray(payload.quotes)) {
        return { valid: false, status: "BREADTH NOT READY", reason: payload.details || payload.error || "BREADTH_FEED_UNAVAILABLE" };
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

  async function fetchOptionExpiry(index, expiry, expectedSpot) {
    const query = new URLSearchParams({ index, expiry });
    const response = await fetchWithTimeout(API + "/api/index-option-chain?" + query.toString(), { cache: "no-store" });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload?.ok !== true || payload.provider !== "UPSTOX" ||
        payload.index !== index || !Array.isArray(payload.data) || payload.data.length < 5) {
      return { expiry, ready: false, reason: payload.error || "OPTION_CHAIN_UNAVAILABLE" };
    }
    const spot = Number(payload.underlyingSpotPrice);
    const validRows = payload.data.every(row => Number.isFinite(Number(row.strikePrice)) &&
      Number(row.strikePrice) > 0 && Number(row.underlyingSpotPrice) > 0);
    const receivedAt = Date.parse(payload.receivedAt || "");
    if (!validRows || !Number.isFinite(spot) || spot <= 0 ||
        !Number.isFinite(expectedSpot) || expectedSpot <= 0 ||
        Math.abs(spot - expectedSpot) / expectedSpot > 0.005 ||
        !Number.isFinite(receivedAt) || Date.now() - receivedAt > 120000 || receivedAt - Date.now() > 30000) {
      return { expiry, ready: false, reason: "OPTION_CHAIN_DATA_INVALID_OR_STALE" };
    }
    return { expiry: payload.expiry || payload.data[0]?.expiry || expiry, ready: true, spot, rowCount: payload.data.length, receivedAt: payload.receivedAt, rows: payload.data, expectedSpot };
  }

  async function fetchOptionStatus(index, expectedSpot) {
    if (!Number.isFinite(expectedSpot) || expectedSpot <= 0) {
      return { status: "SPOT DATA NOT READY", chains: [] };
    }
    const weekly = await Promise.all([
      fetchOptionExpiry(index, "current_week", expectedSpot),
      fetchOptionExpiry(index, "next_week", expectedSpot)
    ]);
    let available = weekly.filter(item => item.ready);
    let status = available.length === 2 ? "CURRENT + NEXT WEEK READY" :
      available.length === 1 ? (available[0].expiry === weekly[0].expiry ? "CURRENT WEEK ONLY" : "NEXT WEEK ONLY") : "";
    if (!available.length) {
      const monthly = await Promise.all([
        fetchOptionExpiry(index, "current_month", expectedSpot),
        fetchOptionExpiry(index, "next_month", expectedSpot)
      ]);
      available = monthly.filter(item => item.ready);
      status = available.length === 2 ? "CURRENT + NEXT MONTH READY" :
        available.length === 1 ? "MONTHLY EXPIRY ONLY" : "OPTIONS NOT READY";
    }
    return {
      status: status || "OPTIONS NOT READY",
      chains: available.map(item => ({
        expiry: item.expiry,
        expectedSpot: item.expectedSpot,
        data: item.rows
      }))
    };
  }

  async function runPool(tasks, concurrency, onResult = null) {
    const output = new Array(tasks.length);
    let cursor = 0;
    async function worker() {
      while (cursor < tasks.length) {
        const index = cursor++;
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

  function requiredConfirmationIntervals(interval) {
    const map = {
      1: [15, 30], 2: [15, 30], 3: [15, 30], 5: [15, 30],
      10: [30, 60], 15: [30, 60], 30: [60, 120],
      60: [120, 240], 120: [240]
    };
    return map[Number(interval)] || [];
  }

  function evaluateMultiTimeframeAlignment(results, index, side, interval = 5) {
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

  function countGatedSetups(results) {
    return results.filter(item =>
      item.signalStatus === "GATED • CE SETUP" || item.signalStatus === "GATED • PE SETUP"
    ).length;
  }

  function render(results, scanAt) {
    const body = document.getElementById("multiIndexScanRows");
    const status = document.getElementById("multiIndexScanStatus");
    const summary = document.getElementById("multiIndexScanSummary");
    if (status) status.textContent = "LAST SCAN: " + scanAt.toLocaleTimeString();
    if (summary) {
      const ready = results.filter(item => item.status === "BULLISH BIAS" || item.status === "BEARISH BIAS" || item.status === "SIDEWAYS / MIXED").length;
      const bull = results.filter(item => item.status === "BULLISH BIAS").length;
      const bear = results.filter(item => item.status === "BEARISH BIAS").length;
      const optionReady = INDEXES.filter(index => {
        const row = results.find(item => item.index === index);
        return row && typeof row.optionStatus === "string" &&
          (row.optionStatus.includes("READY") || /ONLY$/.test(row.optionStatus)) &&
          !row.optionStatus.includes("NOT READY");
      }).length;
      const candidates = countGatedSetups(results);
      const futuresReady = INDEXES.filter(index => { const row = results.find(item => item.index === index); return row && row.futuresStatus && row.futuresStatus.includes("VWAP CONFIRM"); }).length;
      summary.textContent = ready + "/60 feeds validated • " + bull + " bullish bias • " + bear + " bearish bias • " + optionReady + "/6 option-chain feeds • " + futuresReady + "/6 futures VWAP confirmations • " + candidates + " gated timeframe CE/PE setups";
    }
    if (!body) return;
    body.replaceChildren();
    for (const item of results) {
      const tr = document.createElement("tr");
      const values = [
        item.index, item.interval + "m", item.status,
        item.rsi == null ? "--" : item.rsi.toFixed(1),
        item.close == null ? "--" : Number(item.close).toLocaleString("en-IN", { maximumFractionDigits: 2 }),
        item.candleCount == null ? (item.reason || "WAIT") : item.candleCount + " candles",
        item.optionStatus || "CHECKING",
        item.futuresStatus || "CHECKING",
        item.breadthStatus || "CHECKING",
        item.signalStatus || "WAIT",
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

  async function refresh() {
    if (running) return;
    running = true;
    const status = document.getElementById("multiIndexScanStatus");
    if (lastResults.length) {
      lastResults = lastResults.map(item => ({
        ...item,
        optionStatus: "REFRESHING",
        futuresStatus: "REFRESHING",
        breadthStatus: "REFRESHING",
        signalStatus: "WAIT • REFRESHING LIVE DATA",
        selectedContract: "--"
      }));
      render(lastResults, lastScanAt || new Date());
    }
    if (status) status.textContent = "SCANNING 6 INDEXES × 10 TIMEFRAMES...";
    try {
      const tasks = INDEXES.flatMap(index => TIMEFRAMES.map(interval => () =>
        fetchOne(index, interval).catch(error => ({
          index, interval, status: "DATA NOT READY",
          reason: String(error?.message || error).slice(0, 100)
        }))
      ));
      const progressRows = INDEXES.flatMap(index => TIMEFRAMES.map(interval => ({
        index, interval, status: "FETCHING CANDLES",
        optionStatus: "CHECKING", futuresStatus: "CHECKING",
        breadthStatus: "CHECKING", signalStatus: "WAIT • VALIDATION PENDING",
        selectedContract: "--"
      })));
      lastResults = progressRows;
      lastScanAt = new Date();
      render(progressRows, lastScanAt);
      const results = await runPool(tasks, CONCURRENCY, (item, index) => {
        progressRows[index] = {
          ...item,
          optionStatus: "CHECKING",
          futuresStatus: "CHECKING",
          breadthStatus: "CHECKING",
          signalStatus: "WAIT • VALIDATION PENDING",
          selectedContract: "--"
        };
        lastResults = progressRows;
        render(progressRows, lastScanAt || new Date());
      });
      const optionStatuses = await runPool(INDEXES.map(index => async () => {
        const fiveMinute = results.find(item => item.index === index && item.interval === 5);
        const validSpot = fiveMinute && ["BULLISH BIAS", "BEARISH BIAS", "SIDEWAYS / MIXED"].includes(fiveMinute.status)
          ? fiveMinute.close : null;
        return { index, ...(await fetchOptionStatus(index, validSpot)) };
      }), 3);
      const optionMap = new Map(optionStatuses.map(item => [item.index, item]));
      const futuresStatuses = await runPool(INDEXES.map(index => async () => {
        const fiveMinute = results.find(item => item.index === index && item.interval === 5);
        const spotBias = fiveMinute && ["BULLISH BIAS", "BEARISH BIAS", "SIDEWAYS / MIXED"].includes(fiveMinute.status)
          ? fiveMinute.status : null;
        return { index, status: await fetchFutureConfirmation(index, fiveMinute?.close, spotBias) };
      }), 3);
      const futuresMap = new Map(futuresStatuses.map(item => [item.index, item.status]));
      // Breadth is fetched once per index per scan and is a mandatory final-signal gate.
      const breadthStatuses = await runPool(INDEXES.map(index => async () => ({
        index, ...(await fetchBreadth(index))
      })), 3);
      const breadthMap = new Map(breadthStatuses.map(item => [item.index, item]));
      for (const item of results) {
        const optionData = optionMap.get(item.index) || { status: "OPTIONS NOT READY", chains: [] };
        const breadthData = breadthMap.get(item.index) || {
          valid: false, status: "BREADTH NOT READY", reason: "BREADTH_FEED_UNAVAILABLE"
        };
        item.optionStatus = optionData.status;
        item.futuresStatus = futuresMap.get(item.index) || "FUTURES DATA NOT READY";
        item.breadthStatus = breadthData.valid ? breadthData.status : "BREADTH NOT READY • " + breadthData.reason;
        if (["BULLISH BIAS", "BEARISH BIAS"].includes(item.status)) {
          const fiveMinute = results.find(row => row.index === item.index && row.interval === 5);
          let analysis = root.MultiIndexOptionEngine?.evaluate({
            technical: item,
            futuresStatus: item.futuresStatus,
            breadth: breadthData,
            chains: optionData.chains,
            // Option quotes are referenced to the current 5-minute spot snapshot;
            // the risk plan itself is calculated from this row's own timeframe.
            spot: Number.isFinite(fiveMinute?.close) ? fiveMinute.close : item.close,
            priceAction: root.MultiIndexPriceAction?.analyze(
              item.candles,
              item.status === "BULLISH BIAS" ? "BULLISH" : "BEARISH",
              { interval: item.interval, maxRiskPct: 1, rewardRisk: 1.5 }
            )
          }) || { action: "WAIT", reason: "OPTION_ENGINE_NOT_LOADED" };
          if (analysis.action === "PRELIMINARY_CANDIDATE") {
            const alignment = evaluateMultiTimeframeAlignment(results, item.index, analysis.side, item.interval);
            if (!alignment.valid) analysis = { action: "WAIT", reason: alignment.reason };
          }
          item.signalStatus = analysis.action === "PRELIMINARY_CANDIDATE"
            ? "GATED • " + analysis.optionType + " SETUP"
            : "WAIT • " + analysis.reason;
          item.selectedContract = analysis.contract
            ? analysis.contract.strikePrice + " " + analysis.contract.optionType + " • " + analysis.contract.expiry +
              (analysis.underlyingPlan ? " • Spot E " + analysis.underlyingPlan.entry.toFixed(2) +
                " / SL " + analysis.underlyingPlan.stopLoss.toFixed(2) +
                " / T " + analysis.underlyingPlan.target.toFixed(2) +
                " (" + analysis.underlyingPlan.rewardRisk + "R)" : "")
            : "--";
          item.optionAnalysis = analysis;
        } else {
          item.signalStatus = "WAIT • NO CLEAR TECHNICAL DIRECTION";
          item.selectedContract = "--";
        }
      }
      lastResults = results;
      lastScanAt = new Date();
      render(results, lastScanAt);
    } catch (error) {
      lastResults = makeUnavailableRows("SCAN_REFRESH_FAILED");
      lastScanAt = new Date();
      render(lastResults, lastScanAt);
      if (status) status.textContent = "SCAN ERROR • " + String(error?.message || error).slice(0, 90);
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return;
    refresh();
    timer = setInterval(refresh, REFRESH_MS);
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  root.MultiIndexScanner = Object.freeze({ start, stop, refresh, fetchBreadth, evaluateFutureVwap, getResults: () => lastResults, getLastScanAt: () => lastScanAt, analyzeCandles: biasFromCandles, evaluateMultiTimeframeAlignment, makeUnavailableRows, countGatedSetups });
})(typeof window !== "undefined" ? window : globalThis);
