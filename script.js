
"use strict";

const $ = id => document.getElementById(id);

const bases = {
  NIFTY: 23500,
  BANKNIFTY: 51000,
  FINNIFTY: 24000,
  MIDCPNIFTY: 12500,
  SENSEX: 78000,
  BANKEX: 59000
};

const money = n => Number(n).toLocaleString("en-IN", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

let indexName = "NIFTY";
let price = bases.NIFTY;
let startPrice = price;

let candles = [];
let hoveredCandleIndex = null;
let chartHoverPoint = null;
let markers = [];
let activeSide = null;
let chartLevels = null;

const ALERTS_STORAGE_KEY = "ai-trade-by-darshan-live-alerts-v1";
let alertsEnabled = false;
try {
  alertsEnabled = localStorage.getItem(ALERTS_STORAGE_KEY) === "true" &&
    ("Notification" in window) && Notification.permission === "granted";
} catch (_) {
  alertsEnabled = false;
}
let paused = false;
let eventLog = [];
let tickCount = 0;

let isLiveMode = false;
let tickTimer = null;
let liveTimer = null;
let liveQuoteTimer = null;
let liveQuoteInFlight = false;
let liveRefreshPending = false;
let liveWs = null;
let liveWsReconnectTimer = null;
let liveWsHandshakeTimer = null;
let liveWsConnectStartedAt = 0;
let liveWsAuthInFlight = false;
let liveWsConnected = false;
let liveWsRetryDelay = 3000;
let liveIndexInstrumentKey = null;
let liveIndexInstrumentOwner = null;
let marketOverviewCandles = [];
let marketOverviewIndex = null;
let marketOverviewPreviousClose = null;
let marketOverviewInFlight = false;
let marketOverviewPendingIndex = null;
let liveWsInstrumentKey = null;
let liveWsIndex = null;
let liveWsSubscribedKeys = new Set();
let upstoxMarketStatus = null;
let upstoxMarketExchange = null;
let upstoxMarketCheckedAt = 0;
let officialIndexCloseSnapshot = null;
let officialIndexCloseRefreshAt = 0;
let officialIndexCloseInFlight = false;
let officialIndexCloseLastError = null;
let officialIndexCloseTimer = null;
let upstoxMarketStatusTimer = null;
let lastWsTickAt = 0;
let lastAnyIndexTickAt = 0;
let lastWsMessageAt = 0;
let lastWsConnectionAt = 0;
let wsMessageCount = 0;
let wsLastFeedKey = "";
let wsWatchdogTimer = null;
let optionChainTimer = null;
let optionChainInFlight = false;
let optionChainRefreshPending = false;
let optionChainSnapshot = null;
let optionChainDisplaySnapshot = null;
let optionChainLiveSides = new Map();
let optionChainLiveCells = new Map();
let optionChainSelectedExpiry = "";
let optionChainExpiryIndex = "";
let heavyweightTimer = null;
let heavyweightInFlight = false;
let heavyweightSnapshot = null;
let liveAnalysisResult = null;
let activePaperTrade = null;
let lastPaperEntryCandleTime = null;

// Live signal validation is read-only. Keep legacy NIFTY paper-entry creation
// disabled until the separate paper-trading stage is explicitly approved.
const LEGACY_NIFTY_PAPER_ENTRIES_ENABLED = false;

const PAPER_STATE_KEY = "ai-trade-by-darshan-paper-position-v1";
const PAPER_HISTORY_KEY = "ai-trade-by-darshan-paper-history-v1";
let paperTradeHistory = [];

function persistPaperState() {
  try {
    // Keep the last-entry candle lock even after a position closes. Otherwise a
    // page reload could reopen the same signal candle as a duplicate paper trade.
    localStorage.setItem(PAPER_STATE_KEY, JSON.stringify({
      activePaperTrade: activePaperTrade || null,
      lastPaperEntryCandleTime
    }));
  } catch (_) {
    // Paper tracking remains in-memory if browser storage is unavailable.
  }
}

function recordPaperTrade(position, exit) {
  const bullish = position.optionType ? true : position.side === "BULLISH";
  const points = bullish ? Number(exit.exitPrice) - Number(position.entry) : Number(position.entry) - Number(exit.exitPrice);
  const lotCalculation = position.optionType
    ? MarketMath.calculateOptionLotPnl(position.entry, exit.exitPrice, position.lotSize, 1)
    : { available: false };
  const validLotSize = lotCalculation.available === true;
  const lots = validLotSize ? lotCalculation.lots : null;
  const quantity = validLotSize ? lotCalculation.quantity : null;
  const entryValue = validLotSize ? lotCalculation.entryValue : null;
  const exitValue = validLotSize ? lotCalculation.exitValue : null;
  const grossPnl = validLotSize ? lotCalculation.grossPnl : null;
  const record = { side: position.side, displaySide: position.optionType
    ? position.optionType + " " + position.strikePrice +
      (validLotSize ? " • " + lots + " LOT • QTY " + quantity : " • LOT SIZE NOT READY")
    : position.side,
    lotSize: validLotSize ? Number(position.lotSize) : null,
    lots, quantity, entryValue, exitValue, grossPnl,
    entry: Number(position.entry), exitPrice: Number(exit.exitPrice),
    target: Number(position.target), stopLoss: Number(position.stopLoss), reason: exit.reason, points,
    entryTime: position.entryTime, exitTime: exit.exitTime || new Date().toISOString() };
  paperTradeHistory.push(record);
  paperTradeHistory = paperTradeHistory.slice(-500);
  try { localStorage.setItem(PAPER_HISTORY_KEY, JSON.stringify(paperTradeHistory)); } catch (_) {}
  renderPaperJournal();
}

function renderPaperJournal() {
  const total = paperTradeHistory.length;
  const wins = paperTradeHistory.filter(item => item.points > 0).length;
  const losses = paperTradeHistory.filter(item => item.points < 0).length;
  const netPoints = paperTradeHistory.reduce((sum, item) => sum + item.points, 0);
  const setText = (id, value) => { const node = $(id); if (node) node.textContent = value; };
  setText("paperTradeCount", String(total));
  setText("paperWinRate", total ? (wins / total * 100).toFixed(1) + "%" : "--");
  setText("paperNetPoints", total ? (netPoints > 0 ? "+" : "") + netPoints.toFixed(2) : "--");
  setText("paperWinLoss", total ? wins + " W • " + losses + " L" : "--");
  const body = $("paperJournalRows");
  if (!body) return;
  body.replaceChildren();
  if (!total) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 6; cell.textContent = "No completed paper trades recorded yet.";
    cell.style.textAlign = "center"; cell.style.padding = "12px"; row.appendChild(cell); body.appendChild(row);
    return;
  }
  for (const item of [...paperTradeHistory].reverse().slice(0, 20)) {
    const row = document.createElement("tr");
    const grossText = item.grossPnl != null && Number.isFinite(Number(item.grossPnl))
      ? (Number(item.grossPnl) > 0 ? "+" : "") + money(item.grossPnl)
      : "--";
    const values = [new Date(item.exitTime).toLocaleString(), item.displaySide || item.side,
      money(item.entry) + " → " + money(item.exitPrice), item.reason,
      (item.points > 0 ? "+" : "") + item.points.toFixed(2) + " pts", grossText];
    for (const value of values) {
      const cell = document.createElement("td"); cell.textContent = value;
      cell.style.padding = "7px 5px"; cell.style.borderTop = "1px solid #294563"; row.appendChild(cell);
    }
    body.appendChild(row);
  }
}

function restorePaperState() {
  try {
    const historyRaw = localStorage.getItem(PAPER_HISTORY_KEY);
    const history = historyRaw ? JSON.parse(historyRaw) : [];
    paperTradeHistory = Array.isArray(history) ? history.filter(item => item && ["BULLISH", "BEARISH"].includes(item.side) && Number.isFinite(Number(item.entry)) && Number.isFinite(Number(item.exitPrice)) && Number.isFinite(Number(item.points)) && typeof item.exitTime === "string").slice(-500) : [];
    renderPaperJournal();
    const raw = localStorage.getItem(PAPER_STATE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    const savedLastEntryTime = Date.parse(saved?.lastPaperEntryCandleTime || "");
    if (Number.isFinite(savedLastEntryTime) && savedLastEntryTime <= Date.now() + 30000) {
      lastPaperEntryCandleTime = new Date(savedLastEntryTime).toISOString();
    }
    const position = saved?.activePaperTrade;
    if (!position) return;
    const entryTime = Date.parse(position?.entryTime || "");
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
    }).format(new Date());
    const entryDay = Number.isFinite(entryTime)
      ? new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
        }).format(new Date(entryTime))
      : "";
    const valid = position &&
      ["BULLISH", "BEARISH"].includes(position.side) &&
      [position.entry, position.target, position.stopLoss].every(value => Number.isFinite(Number(value))) &&
      Number(position.entry) > 0 && Number(position.target) > 0 && Number(position.stopLoss) > 0 &&
      Number.isFinite(entryTime) && entryTime <= Date.now() + 30000 && Date.now() - entryTime <= 5 * 24 * 60 * 60 * 1000;
    if (valid) {
      // Existing paper positions were created by the NIFTY-only strategy.
      // Keep the feed identity explicit when restoring older saved positions.
      position.index = position.index || "NIFTY";
      activePaperTrade = position;
      lastPaperEntryCandleTime = lastPaperEntryCandleTime ||
        position.lastEvaluatedAt || position.entryTime;
    } else {
      // Discard an invalid open position, but retain any valid entry-candle
      // lock so a reload cannot duplicate a signal already consumed today.
      activePaperTrade = null;
      persistPaperState();
    }
  } catch (_) {
    try { localStorage.removeItem(PAPER_STATE_KEY); } catch (_) {}
  }
}
let futureCandleTimer = null;
let futureCandleInFlight = false;
let futureCandleRefreshPending = false;
let futureCandles = [];
let futureIndex = null;
let futureInstrumentKey = null;
let futureTradingSymbol = null;
let futureReceivedAt = null;
let futureCandleTotalCount = 0;
let futureVolumeCandleCount = 0;
let lastClosedFutureSnapshotAttemptAt = 0;
let futureFeedConnected = false;
let futureFeedError = null;
let liveConnected = false;
let liveRefreshInFlight = false;
let lastLivePollAt = null;
let timeframeMinutes = 5;
const LIVE_API = "https://ai-trade-by-darshan-server.darshanthakkar1992.workers.dev";

function liveRequestOptions(timeoutMs = 15000) {
  // AbortSignal.timeout applies while the response body is being consumed too,
  // preventing a stalled API stream from leaving a feed marked in-flight forever.
  const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  return signal ? { cache: "no-store", signal } : { cache: "no-store" };
}

let ticksInCurrentCandle = 0;
let currentCandle = null;
let currentCandleStartedAt = null;
let candleJustClosed = false;

let waitingForFreshConfirmation = false;
let neutralTicksAfterClose = 0;
let pendingSignal = null;
let pendingSignalTicks = 0;

const REQUIRED_SIGNAL_TICKS = 2;
const REQUIRED_NEUTRAL_TICKS = 2;

const timeframeLabels = {
  1: "1 Min", 2: "2 Min", 3: "3 Min", 5: "5 Min",
  10: "10 Min", 15: "15 Min", 30: "30 Min",
  60: "1 Hour", 120: "2 Hours", 240: "4 Hours"
};

function getTimeframeLabel() {
  return timeframeLabels[timeframeMinutes] || "5 Min";
}

function getTicksPerCandle() {
  return timeframeMinutes * 20;
}

function resetConfirmation() {
  waitingForFreshConfirmation = false;
  neutralTicksAfterClose = 0;
  pendingSignal = null;
  pendingSignalTicks = 0;
}

/* DASHBOARD STATUS */

function updateLiveScopeControls() {
  const live = isLiveMode;
  const timeframeSelect = $("timeframe");
  const indexSelect = $("indexSelect");

  if (timeframeSelect) {
    for (const option of timeframeSelect.options) option.disabled = false;
  }
  if (indexSelect) {
    for (const option of indexSelect.options) option.disabled = false;
  }
}

function syncSelectedIndexUI() {
  const selector = $("indexSelect");
  if (selector && selector.value !== indexName) selector.value = indexName;
  const board = $("indexBoard");
  if (!board) return;
  for (const card of board.querySelectorAll("[data-chart-index]")) {
    card.setAttribute("aria-pressed", String(card.dataset.chartIndex === indexName));
  }
}

function setDashboardStatus(source, chart, scenario, scenarioColor) {
  if ($("dataSourceStatus")) $("dataSourceStatus").textContent = source;
  if ($("chartStatus")) $("chartStatus").textContent = chart;

  if ($("scenarioStatus")) {
    $("scenarioStatus").textContent = scenario;
    $("scenarioStatus").style.color = scenarioColor || "#ffd323";
  }
}

function updateScenarioStatus() {
  if (isLiveMode) {
    // Market/session status takes priority over the paper monitor. A persisted
    // paper-position manager may be enabled on weekends, but it cannot perform
    // fresh live bid checks while the exchange is closed.
    if (!isIndianMarketSession()) {
      const closed = hasFreshUpstoxMarketStatus() && upstoxMarketStatus.open === false;
      setDashboardStatus(closed ? "UPSTOX • MARKET CLOSED" : "UPSTOX • STATUS UNKNOWN",
        closed ? "HISTORICAL CANDLES ONLY" : "LIVE DATA PAUSED",
        closed ? "NO ENTRY • MARKET CLOSED" : "NO ENTRY • STATUS UNVERIFIED", "#ffb52e");
      return;
    }
    if (window.MultiIndexPaperTrading?.isEnabled?.() && !activePaperTrade) {
      const paperPosition = window.MultiIndexPaperTrading.getPosition(indexName);
      if (paperPosition) {
        const monitorPaused = /PAUSED|STALE|FAILED|NO EXECUTABLE BID/i.test(String(paperPosition.status || ""));
        setDashboardStatus("UPSTOX ANALYTICS", "SIX-INDEX OPTION PAPER MONITOR",
          "BUY " + paperPosition.optionType + " • " + paperPosition.index +
          (monitorPaused ? " • MONITOR PAUSED" : " • LIVE BID CHECK"), "#ffb52e");
      } else {
        setDashboardStatus("UPSTOX ANALYTICS", "SIX-INDEX OPTION PAPER MONITOR",
          "WAIT • NO CONFIRMED ENTRY", "#ffb52e");
      }
      return;
    }
    if (activePaperTrade) {
      setDashboardStatus("UPSTOX ANALYTICS", "LIVE 5-MIN SPOT + FUTURES", "PAPER POSITION • NO ORDER", "#ffb52e");
    } else if (liveAnalysisResult?.action === "PAPER_CANDIDATE") {
      const optionType = liveAnalysisResult.side === "BULLISH" ? "CE" : "PE";
      setDashboardStatus("UPSTOX ANALYTICS", "LIVE 5-MIN SPOT + FUTURES", "BUY " + optionType + " • SIGNAL ONLY", "#ffb52e");
    } else {
      setDashboardStatus(liveConnected ? "UPSTOX ANALYTICS" : "UPSTOX • RECONNECTING", liveConnected ? "LIVE 5-MIN SPOT + FUTURES" : "LIVE DATA UNAVAILABLE", liveConnected ? "NO ENTRY • WAITING FOR CONFIRMATIONS" : "WAITING FOR LIVE DATA", "#ffb52e");
    }
    return;
  }

  if (paused) {
    setDashboardStatus("SYNTHETIC DATA", "PAUSED", "SIMULATOR PAUSED", "#ffb52e");
    return;
  }

  if (activeSide) {
    setDashboardStatus(
      "SYNTHETIC DATA",
      "CHART RUNNING",
      activeSide.type === "BULLISH" ? "BULLISH TREND ACTIVE" : "BEARISH TREND ACTIVE",
      activeSide.type === "BULLISH" ? "#19e65c" : "#ff3949"
    );
    return;
  }

  if (waitingForFreshConfirmation) {
    setDashboardStatus("SYNTHETIC DATA", "CHART RUNNING", "WAITING FOR RESET", "#ffb52e");
    return;
  }

  setDashboardStatus("SYNTHETIC DATA", "CHART RUNNING", "WAITING FOR SIGNAL", "#35a9ff");
}

/* SYMBOLS */

function setMarketSymbols(trend) {
  const bullCard = document.querySelector(".ce-card .signal-title span");
  const bearCard = document.querySelector(".pe-card .signal-title span");
  const trendIcon = document.querySelector(".bull-icon");

  if (bullCard) bullCard.textContent = "🐂";
  if (bearCard) bearCard.textContent = "🐻";

  if (trendIcon) {
    trendIcon.textContent =
      trend === "BULLISH" ? "🐂" :
      trend === "BEARISH" ? "🐻" : "📊";
  }
}

/* CANDLE GENERATION */

function makeCandle(p, drift = 0) {
  const o = p;
  const c = o + (Math.random() - 0.5) * o * 0.000065 + drift;
  const h = Math.max(o, c) + Math.random() * o * 0.000025;
  const l = Math.min(o, c) - Math.random() * o * 0.000025;

  return {
    open: o,
    close: c,
    high: h,
    low: l,
    volume: 900 + Math.random() * 1200
  };
}

function initChart() {
  candles = [];
  markers = [];

  let p = bases[indexName];

  for (let i = 0; i < 110; i++) {
    const phase = Math.floor(i / 15) % 2;
    const drift = (phase === 0 ? 1 : -1) * p * 0.00015;
    const c = makeCandle(p, drift);

    candles.push(c);
    p = c.close;
  }

  price = p;
  startPrice = candles[0].open;

  currentCandle = null;
  currentCandleStartedAt = null;
  ticksInCurrentCandle = 0;
  candleJustClosed = false;
}

function addCandle() {
  const ticksPerCandle = getTicksPerCandle();

  const phase = Math.floor(tickCount / Math.max(ticksPerCandle * 3, 1)) % 2;
  const drift = (phase === 0 ? 1 : -1) * price * 0.000012;
  const micro = makeCandle(price, drift);

  price = micro.close;
  candleJustClosed = false;

  if (!currentCandle) {
    currentCandleStartedAt = Date.now();
    currentCandle = {
      open: micro.open,
      high: micro.high,
      low: micro.low,
      close: micro.close,
      volume: micro.volume
    };

    candles.push(currentCandle);
  } else {
    currentCandle.high = Math.max(currentCandle.high, micro.high);
    currentCandle.low = Math.min(currentCandle.low, micro.low);
    currentCandle.close = micro.close;
    currentCandle.volume += micro.volume;
  }

  ticksInCurrentCandle++;

  if (currentCandleStartedAt && Date.now() - currentCandleStartedAt >= timeframeMinutes * 60 * 1000) {
    candleJustClosed = true;
    currentCandle = null;
    currentCandleStartedAt = null;
    ticksInCurrentCandle = 0;
  }

  if (candles.length > 110) {
    candles.shift();

    markers.forEach(m => {
      m.index = Math.max(0, m.index - 1);
    });
  }

  return candles[candles.length - 1];
}

/* INDICATORS */

function futureVolumeMetrics() {
  if (!isLiveMode || !futureFeedConnected || futureIndex !== indexName ||
      timeframeMinutes !== 5 || futureCandles.length < 2 || !candles.length) {
    return { vwap: null, volumeAvailable: false, volumeOK: false, basis: null, status: "WAITING FOR FUTURES DATA" };
  }

  const latestFuture = futureCandles[futureCandles.length - 1];
  const latestSpot = candles[candles.length - 1];
  const sessionFilter = window.MultiIndexScanner?.isRegularCashSessionCandle;
  if (typeof sessionFilter !== "function" ||
      !sessionFilter(latestFuture.timestamp, 5) ||
      !sessionFilter(latestSpot.timestamp, 5)) {
    return { vwap: null, volumeAvailable: false, volumeOK: false, basis: null, status: "FUTURES / SPOT OUTSIDE REGULAR SESSION" };
  }
  const futureTime = Date.parse(latestFuture.timestamp);
  const spotTime = Date.parse(latestSpot.timestamp || "");
  if (!Number.isFinite(futureTime) || !Number.isFinite(spotTime)) {
    return { vwap: null, volumeAvailable: false, volumeOK: false, basis: null, status: "INVALID CANDLE TIME" };
  }

  const timeGap = Math.abs(futureTime - spotTime);
  const marketOpen = isIndianMarketSession(new Date());
  const activeBucketTime = currentFiveMinuteBucket(new Date()).getTime();
  const feedAge = Date.now() - futureTime;
  const fresh = timeGap <= 5 * 60 * 1000 && (!marketOpen || (feedAge >= -5 * 60 * 1000 && feedAge <= 10 * 60 * 1000));
  if (!fresh) {
    return { vwap: null, volumeAvailable: false, volumeOK: false, basis: null, status: "FUTURES / SPOT TIME MISMATCH" };
  }

  // Use an exact common completed 5-minute candle for the Futures-minus-Spot basis.
  const spotByTime = new Map(candles
    .filter(row => row.timestamp && Number.isFinite(Date.parse(row.timestamp)))
    .map(row => [Date.parse(row.timestamp), row]));
  let commonFuture = null;
  let commonSpot = null;
  for (let i = futureCandles.length - 1; i >= 0; i--) {
    const candidateTime = Date.parse(futureCandles[i].timestamp);
    if (!sessionFilter(futureCandles[i].timestamp, 5)) continue;
    if (marketOpen && candidateTime >= activeBucketTime) continue;
    const match = spotByTime.get(candidateTime);
    if (match) {
      commonFuture = futureCandles[i];
      commonSpot = match;
      break;
    }
  }
  if (!commonFuture || !commonSpot ||
      Math.abs(futureTime - Date.parse(commonFuture.timestamp)) > 5 * 60 * 1000 ||
      Math.abs(spotTime - Date.parse(commonSpot.timestamp)) > 5 * 60 * 1000) {
    return { vwap: null, volumeAvailable: false, volumeOK: false, basis: null, status: "NO MATCHING SPOT / FUTURES CANDLE" };
  }

  // The VWAP remains today's cumulative futures VWAP, converted to a
  // comparable spot reference using the exact common candle's basis.
  const basis = commonFuture.close - commonSpot.close;
  const sessionDate = istSessionDate(latestFuture.timestamp);
  const sessionRows = futureCandles.filter(row => {
    const rowTime = Date.parse(row.timestamp || "");
    return istSessionDate(row.timestamp) === sessionDate &&
      sessionFilter(row.timestamp, 5) && Number(row.volume) > 0 &&
      Number.isFinite(rowTime) && (!marketOpen || rowTime < activeBucketTime);
  });

  let pv = 0;
  let totalVolume = 0;
  for (const row of sessionRows) {
    const volume = Number(row.volume) || 0;
    const typical = (row.high + row.low + row.close) / 3;
    if (volume > 0 && Number.isFinite(typical)) {
      pv += typical * volume;
      totalVolume += volume;
    }
  }

  // Relative volume compares today's latest completed 5-minute candle with
  // the same time slot in up to five prior sessions, reducing intraday
  // time-of-day bias. At least three prior sessions are mandatory.
  const relativeVolume = MarketMath.evaluateIntradayRelativeVolume(futureCandles, Date.now());

  return {
    vwap: totalVolume > 0 ? (pv / totalVolume) - basis : null,
    volumeAvailable: relativeVolume.available === true,
    volumeOK: relativeVolume.available === true && relativeVolume.volumeOK === true,
    volumeBaseline: relativeVolume.averageVolume ?? null,
    volumeSamples: relativeVolume.historicalSamples || 0,
    basis,
    status: totalVolume > 0 ? "LIVE FUTURES VOLUME" : "VWAP NOT AVAILABLE"
  };
}

function indicators(sourceCandles = candles) {
  const dataCandles = Array.isArray(sourceCandles) ? sourceCandles : candles;
  const closes = dataCandles.map(x => x.close);

  // Preserve the educational simulator's own synthetic-volume calculations.
  if (!isLiveMode) {
    const volumes = dataCandles.map(x => Number(x.volume) || 0);
    const recentVolumes = volumes.slice(-20);
    const volumeAvailable = recentVolumes.length === 20 && recentVolumes.every(v => v > 0);
    const averageVolume = volumeAvailable
      ? recentVolumes.reduce((sum, value) => sum + value, 0) / recentVolumes.length
      : null;
    const latest = dataCandles[dataCandles.length - 1];
    const sessionDate = latest?.timestamp ? String(latest.timestamp).slice(0, 10) : null;
    const sessionCandles = sessionDate
      ? dataCandles.filter(row => String(row.timestamp || "").slice(0, 10) === sessionDate)
      : dataCandles;
    let pv = 0;
    let totalVolume = 0;
    for (const row of sessionCandles) {
      const volume = Number(row.volume) || 0;
      if (volume <= 0) continue;
      pv += ((row.high + row.low + row.close) / 3) * volume;
      totalVolume += volume;
    }
    return {
      e9: MarketMath.ema(closes, 9),
      e20: MarketMath.ema(closes, 20),
      e50: MarketMath.ema(closes, 50),
      rsi: MarketMath.rsi(closes),
      macd: MarketMath.macd(closes),
      adx: MarketMath.adx(dataCandles, 14),
      vwap: totalVolume > 0 ? pv / totalVolume : null,
      volumeAvailable,
      volumeOK: volumeAvailable && volumes[volumes.length - 1] > averageVolume,
      futuresStatus: "DEMO SYNTHETIC VOLUME",
      futuresBasis: null
    };
  }

  // Only compare the selected index's own 5-minute spot and futures series.
  const futures = timeframeMinutes === 5
    ? futureVolumeMetrics()
    : {
        vwap: null,
        volumeAvailable: false,
        volumeOK: false,
        status: "SELECT 5-MIN FOR FUTURES VWAP",
        basis: null
      };
  return {
    e9: MarketMath.ema(closes, 9),
    e20: MarketMath.ema(closes, 20),
    e50: MarketMath.ema(closes, 50),
    rsi: MarketMath.rsi(closes),
    macd: MarketMath.macd(closes),
    adx: MarketMath.adx(dataCandles, 14),
    vwap: futures.vwap,
    volumeAvailable: futures.volumeAvailable,
    volumeOK: futures.volumeOK,
    futuresStatus: futures.status,
    futuresBasis: futures.basis
  };
}

/* LIVE SIGNAL READINESS — PAPER ONLY */
const OPTION_PAPER_STOP_PCT = 0.20;
const OPTION_PAPER_TARGET_R = 1.5;

function renderOptionBuyerCandidate(candidate, status, reason = "") {
  const set = (id, value) => { const node = $(id); if (node) node.textContent = value; };
  set("optionBuyerStatus", status);
  if (!candidate) {
    set("optionBuyerContract", "--"); set("optionBuyerExpiry", "--");
    set("optionBuyerBidAsk", "--"); set("optionBuyerPremium", "--");
    set("optionBuyerSpread", "--"); set("optionBuyerLiquidity", "--");
    set("optionBuyerReason", reason || "Waiting for a fully confirmed NIFTY direction and valid option quotes.");
    return;
  }
  set("optionBuyerContract", "NIFTY " + candidate.strikePrice + " " + candidate.optionType +
    " • LOT " + (Number.isInteger(Number(candidate.lotSize)) && Number(candidate.lotSize) > 0 ? candidate.lotSize : "NOT READY"));
  set("optionBuyerExpiry", candidate.expiry || "Expiry unavailable");
  set("optionBuyerBidAsk", money(candidate.bidPrice) + " / " + money(candidate.askPrice));
  set("optionBuyerPremium", money(candidate.ltp));
  set("optionBuyerSpread", candidate.spreadPct.toFixed(2) + "%");
  set("optionBuyerLiquidity", candidate.volume.toLocaleString("en-IN") + " / " + candidate.oi.toLocaleString("en-IN"));
  const greekSummary = candidate.greeksAvailable
    ? "Greeks: Δ " + candidate.delta.toFixed(2) + " • Θ " + candidate.theta.toFixed(2) + " • IV " + candidate.iv.toFixed(1) + "%"
    : "Greeks unavailable; fallback selection uses live quote and liquidity only.";
  set("optionBuyerReason", reason || ("Current + next expiry compared. Official lot size " +
    candidate.lotSize + " • Spread " + candidate.spreadPct.toFixed(2) + "% • Strike distance " +
    candidate.strikeDistancePct.toFixed(2) + "% • " + greekSummary + " • Paper only."));
}

function updateLiveAnalysis() {
  if (!isLiveMode) return;
  if (window.MultiIndexPaperTrading?.isEnabled?.() && !activePaperTrade) {
    const position = window.MultiIndexPaperTrading.getPosition(indexName);
    clearSide("ce");
    clearSide("pe");
    if (position) {
      const side = position.optionType === "CE" ? "ce" : "pe";
      const prefix = position.index + " • BUY " + position.optionType;
      $(side + "Status").textContent = "PAPER MONITORING • LIVE BID";
      $(side + "Entry").textContent = money(position.entryPremium);
      $(side + "Target").textContent = money(position.targetPremium);
      $(side + "SL").textContent = money(position.stopLossPremium);
      $("optionBuyerStatus").textContent = "PAPER POSITION ACTIVE • " + position.index;
      $("optionBuyerContract").textContent = position.symbol + " • LOT " + position.lotSize;
      $("optionBuyerExpiry").textContent = position.expiry || "--";
      $("optionBuyerBidAsk").textContent = money(position.lastBid) + " / " + money(position.lastAsk);
      $("optionBuyerPremium").textContent = money(position.lastLtp);
      $("optionBuyerSpread").textContent = "FRESH QUOTE";
      $("optionBuyerLiquidity").textContent = position.quoteStatus || "LIVE BID REQUIRED";
      $("optionBuyerReason").textContent = "Entry uses verified ask; exits are checked against fresh executable bid. " +
        "Underlying reversal uses completed 5-minute candles. " + (position.status || "PAPER MONITORING") + ". No broker orders.";
      $("mainEvent").textContent = prefix;
      $("mainMessage").textContent = "PAPER POSITION • PREMIUM MONITORING";
      $("mainDetail").textContent = "Entry " + money(position.entryPremium) +
        " • Target " + money(position.targetPremium) + " • SL " + money(position.stopLossPremium) +
        " • Latest bid " + money(position.lastBid) + " • " + (position.status || "LIVE BID CHECK") +
        ". Paper only; no broker orders.";
      const monitorPaused = /PAUSED|STALE|FAILED|NO EXECUTABLE BID/i.test(String(position.status || ""));
      setDashboardStatus("UPSTOX ANALYTICS", "SIX-INDEX OPTION PAPER MONITOR",
        "BUY " + position.optionType + " • " + position.index +
        (monitorPaused ? " • MONITOR PAUSED" : " • LIVE BID CHECK"), "#ffb52e");
    } else {
      $("optionBuyerStatus").textContent = "WAIT • SIX-INDEX PAPER ENGINE ACTIVE";
      $("optionBuyerContract").textContent = "--";
      $("optionBuyerExpiry").textContent = "--";
      $("optionBuyerBidAsk").textContent = "--";
      $("optionBuyerPremium").textContent = "--";
      $("optionBuyerSpread").textContent = "--";
      $("optionBuyerLiquidity").textContent = "--";
      $("optionBuyerReason").textContent = "No confirmed paper position. New entries require fresh executable option quotes, official lot size, current index quote, verified market status and all strategy risk gates.";
      $("mainEvent").textContent = "";
      $("mainMessage").textContent = "";
      $("mainDetail").textContent = "";
      setDashboardStatus("UPSTOX ANALYTICS", "SIX-INDEX PAPER MONITOR",
        "WAIT • NO CONFIRMED ENTRY", "#ffb52e");
    }
    updateScenarioStatus();
    return;
  }
  if (indexName !== "NIFTY" || timeframeMinutes !== 5) {
    liveAnalysisResult = null;
    const statusKnown = hasFreshUpstoxMarketStatus();
    const closed = statusKnown && upstoxMarketStatus.open === false;
    setDashboardStatus(closed ? "UPSTOX • MARKET CLOSED" : statusKnown ? "UPSTOX ANALYTICS" : "UPSTOX • STATUS UNKNOWN",
      closed ? "HISTORICAL CANDLES ONLY" : statusKnown ? "LIVE " + timeframeMinutes + "-MIN CANDLES" : "LIVE DATA PAUSED",
      closed ? "WAIT • MARKET CLOSED" : statusKnown ? "WAIT • SIGNAL ENGINE NIFTY 5-MIN ONLY" : "WAIT • STATUS UNKNOWN", "#ffb52e");
    return;
  }
  // The live strategy only accepts NIFTY 5-minute candles for its legacy chart path.
  // The six-index paper scanner is handled independently above.
  const now = Date.now();
  const activeBucket = currentFiveMinuteBucket(new Date()).getTime();
  const completedCandles = candles.filter(c =>
    !c.provisional && !c.localLive &&
    Number.isFinite(Date.parse(c.timestamp)) &&
    (!isIndianMarketSession(new Date()) || Date.parse(c.timestamp) < activeBucket)
  );
  const latest = completedCandles[completedCandles.length - 1];
  const latestAge = latest ? now - Date.parse(latest.timestamp) : Infinity;
  const completedDataFresh = Number.isFinite(latestAge) && latestAge >= -30000 && latestAge <= 10 * 60 * 1000;
  // All live indicators and paper exits use exchange-confirmed completed candles only.
  const x = indicators(completedCandles);

  // Reconcile an earlier open paper position against its final official candle before any new entry.
  if (activePaperTrade && latest) {
    const entryDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(activePaperTrade.entryTime));
    const todayDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
    if (entryDay !== todayDay) {
      if (activePaperTrade.optionType) {
        const chainTime = Date.parse(optionChainSnapshot?.receivedAt || "");
        const chainFresh = Number.isFinite(chainTime) && now - chainTime <= 120000 && chainTime - now <= 30000;
        const row = optionChainSnapshot?.rows?.find(item => item[activePaperTrade.optionType === "CE" ? "call" : "put"]?.instrumentKey === activePaperTrade.instrumentKey);
        const leg = row?.[activePaperTrade.optionType === "CE" ? "call" : "put"];
        const recoveryBid = Number(leg?.bidPrice);
        if (chainFresh && Number.isFinite(recoveryBid) && recoveryBid > 0) {
          const recovered = activePaperTrade;
          recordPaperTrade(recovered, { exitPrice: recoveryBid, reason: "SESSION_RECOVERY_EXIT", exitTime: new Date(now).toISOString() });
          lastPaperEntryCandleTime = latest?.timestamp || activePaperTrade.lastEvaluatedAt || lastPaperEntryCandleTime;
          activePaperTrade = null;
          persistPaperState();
          $("mainEvent").textContent = "OPTION PAPER SESSION RECOVERED";
          $("mainMessage").textContent = "PREVIOUS OPTION POSITION CLOSED • PAPER ONLY";
          $("mainDetail").textContent = "The app was offline across sessions. The option position was reconciled at the first fresh bid quote available after restart; this is not a guaranteed executable fill.";
          setDashboardStatus("UPSTOX ANALYTICS", "OPTION SESSION RECOVERY", "RECOVERED • NO ORDER", "#ffb52e");
          return;
        }
        $("mainEvent").textContent = "OPTION PAPER SESSION • RECOVERY PENDING";
        $("mainMessage").textContent = "NO NEW ENTRY • WAITING FOR VALID OPTION BID";
        $("mainDetail").textContent = "An earlier option paper position cannot be replayed from NIFTY candles. The app will wait for a fresh quote on the exact contract before reconciling it.";
        setDashboardStatus("UPSTOX ANALYTICS", "OPTION SESSION RECOVERY", "NO NEW ENTRY • WAITING FOR QUOTE", "#ffb52e");
        return;
      }
      const priorSession = completedCandles.filter(c => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(c.timestamp)) === entryDay);
      const finalBar = priorSession[priorSession.length - 1];
      const finalParts = finalBar ? indiaTimeParts(new Date(finalBar.timestamp)) : null;
      if (finalBar && finalParts && finalParts.hour === 15 && finalParts.minute === 25) {
        const replayPosition = { ...activePaperTrade };
        let recoveredExit = null;
        for (const bar of priorSession.filter(c => Date.parse(c.timestamp) > Date.parse(activePaperTrade.entryTime))) {
          const replayResult = MarketMath.evaluatePaperExit(replayPosition, bar, {});
          if (replayResult.action === "EXIT") {
            recoveredExit = { ...replayResult, exitTime: new Date(Date.parse(bar.timestamp) + 5 * 60 * 1000).toISOString() };
            break;
          }
          replayPosition.adverseBars = replayResult.adverseBars;
        }
        if (!recoveredExit) {
          recoveredExit = MarketMath.evaluatePaperExit(replayPosition, finalBar, {}, { marketClosed: true });
          recoveredExit.exitTime = new Date(Date.parse(finalBar.timestamp) + 5 * 60 * 1000).toISOString();
        }
        const recovered = { ...recoveredExit, detail: (recoveredExit.detail || "Recovered from prior session data.") + " Historical completed candles were replayed because browser monitoring was unavailable." };
        recordPaperTrade(activePaperTrade, recovered);
        lastPaperEntryCandleTime = latest.timestamp;
        activePaperTrade = null;
        persistPaperState();
        $("mainEvent").textContent = "PAPER SESSION RECOVERED";
        $("mainMessage").textContent = "PREVIOUS SESSION CLOSED • NO OVERNIGHT PAPER POSITION";
        $("mainDetail").textContent = "Prior session candles were replayed for fixed target / stop checks, then the session was reconciled. Review the Paper Trading Journal.";
        setDashboardStatus("UPSTOX ANALYTICS", "LIVE 5-MIN SPOT + FUTURES", "SESSION RECOVERED • NO ORDER", "#ffb52e");
        return;
      }
      $("mainEvent").textContent = "PREVIOUS PAPER SESSION • RECOVERY PENDING";
      $("mainMessage").textContent = "NO NEW ENTRY • VERIFY FINAL SESSION CANDLE";
      $("mainDetail").textContent = "An earlier paper position is held safely until its final official 5-minute candle can be verified. No new paper trade will be created.";
      setDashboardStatus("UPSTOX ANALYTICS", "SESSION RECOVERY", "NO NEW ENTRY • WAITING FOR VERIFIED DATA", "#ffb52e");
      return;
    }
  }

  // Never present a paper position as actively monitored when completed exchange data is stale.
  // Keep the position saved, but wait for a fresh completed candle before evaluating any exit.
  if (activePaperTrade && !activePaperTrade.optionType && !completedDataFresh) {
    $("mainEvent").textContent = "PAPER MONITOR PAUSED • DATA STALE";
    $("mainMessage").textContent = "OPEN PAPER POSITION • WAITING FOR FRESH DATA";
    $("mainDetail").textContent = "Entry " + money(activePaperTrade.entry) +
      " • Target " + money(activePaperTrade.target) +
      " • SL " + money(activePaperTrade.stopLoss) +
      " • No exit decision is made until a fresh completed NIFTY 5-minute candle arrives.";
    setDashboardStatus("UPSTOX ANALYTICS", "LIVE DATA STALE", "PAPER MONITOR PAUSED • NO ORDER", "#ffb52e");
    return;
  }

  // An option bid alone is not enough to claim an exit: exchange status must
  // be freshly verified. After close, only the final completed session candle
  // may trigger the close reconciliation.
  if (activePaperTrade?.optionType) {
    if (!hasFreshUpstoxMarketStatus()) {
      $("mainEvent").textContent = "OPTION PAPER MONITOR PAUSED • STATUS UNKNOWN";
      $("mainMessage").textContent = "OPEN PAPER POSITION • WAITING FOR VERIFIED EXCHANGE STATUS";
      $("mainDetail").textContent = "No target, stop-loss or early-exit decision is made from the last option quote while Upstox market status is unverified.";
      setDashboardStatus("UPSTOX • STATUS UNKNOWN", "OPTION MONITOR PAUSED", "NO NEW EXIT DECISION • NO ORDER", "#ffb52e");
      return;
    }
    if (upstoxMarketStatus.open === false) {
      const latestParts = latest ? indiaTimeParts(new Date(latest.timestamp)) : null;
      const latestDay = latest ? new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
      }).format(new Date(latest.timestamp)) : "";
      const todayParts = indiaTimeParts(new Date(now));
      const todayDay = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
      }).format(new Date(now));
      const finalCompletedSessionCandle = Boolean(latestParts && latestDay === todayDay &&
        latestParts.hour === 15 && latestParts.minute === 25 &&
        todayParts.hour * 60 + todayParts.minute >= 930);
      if (!finalCompletedSessionCandle) {
        $("mainEvent").textContent = "OPTION PAPER MONITOR PAUSED • MARKET CLOSED";
        $("mainMessage").textContent = "OPEN PAPER POSITION • WAITING FOR NEXT VERIFIED OPTION BID";
        $("mainDetail").textContent = "The exchange is closed and the final session candle is not verified. The last option quote is retained for reference only; no stale exit is recorded.";
        setDashboardStatus("UPSTOX ANALYTICS", "OPTION MARKET CLOSED", "PAPER MONITOR PAUSED • NO ORDER", "#ffb52e");
        return;
      }
    }
    const chainTime = Date.parse(optionChainSnapshot?.receivedAt || "");
    const chainFresh = Number.isFinite(chainTime) && now - chainTime <= 120000 && chainTime - now <= 30000;
    const row = optionChainSnapshot?.rows?.find(item => item[activePaperTrade.optionType === "CE" ? "call" : "put"]?.instrumentKey === activePaperTrade.instrumentKey);
    const leg = row?.[activePaperTrade.optionType === "CE" ? "call" : "put"];
    const exitQuote = Number(leg?.bidPrice);
    if (!chainFresh || !Number.isFinite(exitQuote) || exitQuote <= 0) {
      $("mainEvent").textContent = "OPTION PAPER MONITOR PAUSED";
      $("mainMessage").textContent = "WAITING FOR FRESH OPTION BID QUOTE";
      $("mainDetail").textContent = activePaperTrade.optionType + " " + activePaperTrade.strikePrice +
        " • Last known premium " + money(activePaperTrade.lastKnownPrice) +
        " • No exit decision without a fresh valid bid quote.";
      setDashboardStatus("UPSTOX ANALYTICS", "OPTION QUOTE STALE", "PAPER MONITOR PAUSED • NO ORDER", "#ffb52e");
      return;
    }
    activePaperTrade.lastKnownPrice = exitQuote;
    activePaperTrade.lastKnownAt = optionChainSnapshot.receivedAt;
    let premiumExit = MarketMath.evaluateOptionPremiumExit(activePaperTrade, exitQuote);
    let underlyingExit = null;
    if (latest && latest.timestamp !== activePaperTrade.lastEvaluatedAt) {
      const finalParts = indiaTimeParts(new Date(latest.timestamp));
      const latestDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(latest.timestamp));
      const todayDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
      const marketClosed = latestDay === todayDay && finalParts.hour === 15 && finalParts.minute === 25 &&
        indiaTimeParts(new Date(now)).hour * 60 + indiaTimeParts(new Date(now)).minute >= 930;
      underlyingExit = MarketMath.evaluatePaperExit({
        side: activePaperTrade.side,
        entry: activePaperTrade.underlyingEntry,
        target: activePaperTrade.underlyingTarget,
        stopLoss: activePaperTrade.underlyingStopLoss,
        adverseBars: activePaperTrade.adverseBars
      }, latest, x, { marketClosed });
      activePaperTrade.adverseBars = underlyingExit.adverseBars;
      activePaperTrade.lastEvaluatedAt = latest.timestamp;
    }
    const shouldCloseForUnderlying = underlyingExit?.action === "EXIT";
    if (premiumExit.action === "EXIT" || shouldCloseForUnderlying) {
      const reason = premiumExit.action === "EXIT" ? premiumExit.reason :
        (underlyingExit.reason === "MARKET_CLOSE" ? "MARKET_CLOSE" : "UNDERLYING_" + underlyingExit.reason);
      const closed = activePaperTrade;
      recordPaperTrade(closed, { exitPrice: exitQuote, reason, exitTime: new Date(now).toISOString() });
      // Do not allow the same completed signal candle to open another position.
      lastPaperEntryCandleTime = latest?.timestamp || closed.lastEvaluatedAt || lastPaperEntryCandleTime;
      const exitAlert = reason === "TARGET" || reason === "UNDERLYING_TARGET" ? "TARGET" :
        reason === "STOP_LOSS" || reason === "UNDERLYING_STOP_LOSS" ? "SL HIT" :
        reason.includes("EARLY_EXIT") ? "EARLY EXIT" : "PAPER EXIT";
      sendMarketNotification(exitAlert,
        "NIFTY " + closed.strikePrice + " " + closed.optionType +
        " • Exit " + money(exitQuote) + " • Paper only; no order.",
        "paper-exit-" + closed.instrumentKey + "-" + now);
      activePaperTrade = null;
      persistPaperState();
      renderOptionBuyerCandidate(null, "OPTION PAPER TRADE CLOSED • " + reason, "Closed using the latest valid option bid quote. Paper only.");
      $("mainEvent").textContent = "OPTION PAPER TRADE CLOSED • " + reason;
      $("mainMessage").textContent = "BUY " + closed.optionType + " " + closed.strikePrice + " • EXIT";
      const oneLotResult = MarketMath.calculateOptionLotPnl(
        closed.entryPremium, exitQuote, closed.lotSize, closed.lots || 1
      );
      const oneLotQuantity = oneLotResult.available ? oneLotResult.quantity : null;
      const oneLotGross = oneLotResult.available ? oneLotResult.grossPnl : null;
      $("mainDetail").textContent = "Entry " + money(closed.entryPremium) + " • Exit bid " + money(exitQuote) +
        " • 1 Lot Qty " + (Number.isFinite(oneLotGross) ? oneLotQuantity : "--") +
        " • Gross P&L " + (Number.isFinite(oneLotGross) ? money(oneLotGross) : "--") +
        " • Target " + money(closed.targetPremium) + " • SL " + money(closed.stopLossPremium) +
        " • Before charges; paper journal updated; no order.";
      setDashboardStatus("UPSTOX ANALYTICS", "OPTION PAPER EXIT", reason + " • NO ORDER", "#ffb52e");
      return;
    }
    persistPaperState();
    $("mainEvent").textContent = "OPTION PAPER POSITION • MONITORING";
    $("mainMessage").textContent = "BUY " + activePaperTrade.optionType + " " + activePaperTrade.strikePrice + " • PAPER ACTIVE";
    $("mainDetail").textContent = "Entry " + money(activePaperTrade.entryPremium) +
      " • Current bid " + money(exitQuote) +
      " • Target " + money(activePaperTrade.targetPremium) +
      " • SL " + money(activePaperTrade.stopLossPremium) +
      " • Underlying reversal checks " + activePaperTrade.adverseBars + "/2 • No order.";
    setDashboardStatus("UPSTOX ANALYTICS", "LIVE OPTION CHAIN", "OPTION PAPER POSITION • NO ORDER", "#ffb52e");
    return;
  }

  // Monitor an existing paper position once per newly completed exchange candle.
  if (activePaperTrade && latest && latest.timestamp !== activePaperTrade.lastEvaluatedAt) {
    const nowParts = indiaTimeParts(new Date(now));
    const latestParts = indiaTimeParts(new Date(latest.timestamp));
    const latestDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(latest.timestamp));
    const todayDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
    const isFinalSessionCandle = nowParts.hour * 60 + nowParts.minute >= 930 && latestDay === todayDay && latestParts.hour === 15 && latestParts.minute === 25;
    const exit = MarketMath.evaluatePaperExit(activePaperTrade, latest, x, { marketClosed: isFinalSessionCandle });
    activePaperTrade.lastEvaluatedAt = latest.timestamp;
    activePaperTrade.adverseBars = exit.adverseBars;
    if (exit.action === "EXIT") {
      const closedTrade = activePaperTrade;
      recordPaperTrade(closedTrade, exit);
      activePaperTrade = null;
      lastPaperEntryCandleTime = latest.timestamp;
      persistPaperState();
      const label = exit.reason === "TARGET" ? "TARGET HIT" :
        exit.reason === "STOP_LOSS" ? "STOP LOSS HIT" :
        exit.reason === "MARKET_CLOSE" ? "MARKET CLOSE" :
        exit.reason === "SESSION_RECOVERY" ? "SESSION RECOVERY" : "EARLY EXIT";
      const bull = closedTrade.side === "BULLISH";
      $("ceStatus").textContent = bull ? label : "WAIT";
      $("peStatus").textContent = bull ? "WAIT" : label;
      $("mainEvent").textContent = "PAPER TRADE CLOSED • " + label;
      $("mainMessage").textContent = (bull ? "BUY CE" : "BUY PE") + " • " + label;
      $("mainDetail").textContent = "Entry " + money(closedTrade.entry) +
        " • Exit " + money(exit.exitPrice) +
        " • Target " + money(closedTrade.target) +
        " • SL " + money(closedTrade.stopLoss) +
        " • " + exit.detail + " • Paper only; no order.";
      setDashboardStatus("UPSTOX ANALYTICS", "LIVE 5-MIN SPOT + FUTURES", "PAPER TRADE CLOSED • " + label, "#ffb52e");
      const exitAlert = exit.reason === "TARGET" ? "TARGET" :
        exit.reason === "STOP_LOSS" ? "SL HIT" :
        exit.reason === "EARLY_EXIT" ? "EARLY EXIT" : "PAPER EXIT";
      sendMarketNotification(exitAlert,
        "NIFTY " + (bull ? "CE" : "PE") +
        " • Exit " + money(exit.exitPrice) + " • Paper only; no order.",
        "paper-exit-" + latest.timestamp);
      return;
    }
  }

  // Never replace or re-enter while a paper position is being monitored.
  if (activePaperTrade && !isIndianMarketSession(new Date(now))) {
    $("mainEvent").textContent = "PAPER MONITOR PAUSED • MARKET CLOSED";
    $("mainMessage").textContent = "OPEN PAPER POSITION • LIVE MONITORING PAUSED";
    $("mainDetail").textContent = "Entry " + money(activePaperTrade.entry) +
      " • Target " + money(activePaperTrade.target) +
      " • SL " + money(activePaperTrade.stopLoss) +
      " • Historical data remains visible; no live exit monitoring is claimed while the market is closed.";
    setDashboardStatus("UPSTOX • MARKET CLOSED", "HISTORICAL CANDLES ONLY", "PAPER MONITOR PAUSED • NO ORDER", "#ffb52e");
    return;
  }

  if (activePaperTrade) {
    if (latest) { activePaperTrade.lastKnownPrice = Number(latest.close); activePaperTrade.lastKnownAt = latest.timestamp; }
    persistPaperState();
    const bull = activePaperTrade.side === "BULLISH";
    $("mainEvent").textContent = "PAPER POSITION • MONITORING";
    $("mainMessage").textContent = bull ? "BUY / CALL • PAPER ACTIVE" : "SELL / PUT • PAPER ACTIVE";
    $("mainDetail").textContent = "Entry " + money(activePaperTrade.entry) +
      " • Target " + money(activePaperTrade.target) +
      " • SL " + money(activePaperTrade.stopLoss) +
      " • Early-exit checks " + activePaperTrade.adverseBars + "/2 • Monitoring completed 5-minute candles only.";
    setDashboardStatus("UPSTOX ANALYTICS", "LIVE 5-MIN SPOT + FUTURES", "PAPER POSITION • NO ORDER", "#ffb52e");
    return;
  }

  if (!isIndianMarketSession(new Date(now))) {
    const statusKnown = hasFreshUpstoxMarketStatus(now);
    const closed = statusKnown && upstoxMarketStatus.open === false;
    const label = closed ? "MARKET CLOSED" : "UPSTOX STATUS UNKNOWN";
    $("mainEvent").textContent = label + " • PAPER ENTRIES PAUSED";
    $("mainMessage").textContent = closed ? "WAIT FOR THE NEXT VERIFIED LIVE SESSION" : "LIVE SIGNALS PAUSED UNTIL MARKET STATUS IS VERIFIED";
    $("mainDetail").textContent = closed
      ? "Upstox confirms " + upstoxMarketStatus.status + ". Historical candles remain visible; no new paper position can open."
      : "Upstox market status is missing, stale or mismatched. The signal engine fails closed; no new paper position can open.";
    $("ceStatus").textContent = closed ? "WAIT • MARKET CLOSED" : "WAIT • STATUS UNKNOWN";
    $("peStatus").textContent = closed ? "WAIT • MARKET CLOSED" : "WAIT • STATUS UNKNOWN";
    setDashboardStatus(closed ? "UPSTOX • MARKET CLOSED" : "UPSTOX • STATUS UNKNOWN",
      closed ? "HISTORICAL CANDLES ONLY" : "LIVE DATA PAUSED",
      "NO NEW PAPER ENTRY • NO ORDER", "#ffb52e");
    return;
  }

  const result = MarketMath.evaluateLiveSetup({
    now,
    candles: completedCandles,
    indicators: x,
    optionChain: optionChainSnapshot,
    heavyweights: heavyweightSnapshot || { available: false, confirmedSide: null }
  });
  let selectedOption = null;
  if (result.action === "PAPER_CANDIDATE") {
    const selection = MarketMath.selectOptionContract(optionChainSnapshot?.contractRows || optionChainSnapshot?.rows || [], result.side, optionChainSnapshot?.spot);
    if (!selection.available) {
      result.action = "WAIT";
      result.reasons = [selection.reason || "No valid option contract"];
      renderOptionBuyerCandidate(null, "WAIT • OPTION LIQUIDITY CHECK FAILED", result.reasons[0]);
    } else if (!Number.isInteger(Number(selection.contract?.lotSize)) || Number(selection.contract.lotSize) <= 0) {
      result.action = "WAIT";
      result.reasons = ["OFFICIAL_OPTION_LOT_SIZE_NOT_READY"];
      renderOptionBuyerCandidate(null, "WAIT • OFFICIAL LOT SIZE NOT READY", result.reasons[0]);
    } else {
      selectedOption = selection.contract;
      renderOptionBuyerCandidate(selectedOption, "PAPER BUY " + selectedOption.optionType + " • CONFIRMED",
        "Ask-side paper entry / bid-side paper exit • Official lot size " + selectedOption.lotSize + ".");
    }
  } else {
    renderOptionBuyerCandidate(null, "WAIT • NO CONFIRMED DIRECTION", result.reasons.join(" • "));
  }
  // Store the final action after option-contract validation; never expose an
  // underlying-only candidate as an actionable option-buy candidate.
  liveAnalysisResult = result;
  const side = result.side;
  if (LEGACY_NIFTY_PAPER_ENTRIES_ENABLED && result.action === "PAPER_CANDIDATE" && latest &&
      latest.timestamp !== lastPaperEntryCandleTime) {
    if (!selectedOption || !(selectedOption.askPrice > 0) || !(selectedOption.bidPrice > 0)) {
      renderOptionBuyerCandidate(null, "WAIT • OPTION ENTRY QUOTE INVALID", "No paper entry: a valid executable ask/bid quote is required.");
      $("mainEvent").textContent = "OPTION BUY • WAIT";
      $("mainMessage").textContent = "NO PAPER ENTRY • INVALID OPTION QUOTE";
      $("mainDetail").textContent = "Underlying direction was confirmed, but the selected option contract did not pass quote validation.";
      return;
    }
    const premiumEntry = selectedOption.askPrice;
    const premiumRisk = premiumEntry * OPTION_PAPER_STOP_PCT;
    activePaperTrade = {
      index: "NIFTY",
      side,
      optionType: selectedOption.optionType,
      strikePrice: selectedOption.strikePrice,
      expiry: selectedOption.expiry,
      instrumentKey: selectedOption.instrumentKey,
      lotSize: selectedOption.lotSize,
      lots: MarketMath.calculateOptionLotPnl(premiumEntry, premiumEntry, selectedOption.lotSize, 1).lots,
      quantity: MarketMath.calculateOptionLotPnl(premiumEntry, premiumEntry, selectedOption.lotSize, 1).quantity,
      entryValue: MarketMath.calculateOptionLotPnl(premiumEntry, premiumEntry, selectedOption.lotSize, 1).entryValue,
      entry: premiumEntry,
      target: premiumEntry + premiumRisk * OPTION_PAPER_TARGET_R,
      stopLoss: premiumEntry - premiumRisk,
      entryPremium: premiumEntry,
      targetPremium: premiumEntry + premiumRisk * OPTION_PAPER_TARGET_R,
      stopLossPremium: premiumEntry - premiumRisk,
      underlyingEntry: result.entry,
      underlyingTarget: result.target,
      underlyingStopLoss: result.stopLoss,
      entryTime: new Date().toISOString(),
      lastEvaluatedAt: latest.timestamp,
      adverseBars: 0,
      lastKnownPrice: premiumEntry,
      lastKnownAt: new Date().toISOString()
    };
    lastPaperEntryCandleTime = latest.timestamp;
    persistPaperState();
    sendMarketNotification("BUY " + selectedOption.optionType,
      "NIFTY " + selectedOption.strikePrice + " " + selectedOption.optionType +
      " • Entry " + money(activePaperTrade.entryPremium) +
      " • 1 LOT • Qty " + activePaperTrade.quantity +
      " • Entry Value " + money(activePaperTrade.entryValue) +
      " • Target " + money(activePaperTrade.targetPremium) +
      " • SL " + money(activePaperTrade.stopLossPremium) +
      " • " + selectedOption.expiry + " • Paper only; no order.",
      "paper-entry-" + latest.timestamp);
    const bull = side === "BULLISH";
    const activePrefix = bull ? "ce" : "pe";
    const inactivePrefix = bull ? "pe" : "ce";
    $("ceStatus").textContent = bull ? "PAPER BUY CE ACTIVE" : "WAIT";
    $("peStatus").textContent = bull ? "WAIT" : "PAPER BUY PE ACTIVE";
    $(activePrefix + "Entry").textContent = money(activePaperTrade.entryPremium);
    $(activePrefix + "Target").textContent = money(activePaperTrade.targetPremium);
    $(activePrefix + "SL").textContent = money(activePaperTrade.stopLossPremium);
    $(inactivePrefix + "Entry").textContent = $(inactivePrefix + "Target").textContent = $(inactivePrefix + "SL").textContent = "--";
    $("mainEvent").textContent = "PAPER POSITION • OPENED";
    $("mainMessage").textContent = "BUY " + selectedOption.optionType + " • " + selectedOption.strikePrice + " (PAPER)";
    $("mainDetail").textContent = selectedOption.optionType + " " + selectedOption.strikePrice +
      " • 1 Lot • Lot Size " + activePaperTrade.lotSize +
      " • Quantity " + activePaperTrade.quantity +
      " • Estimated Entry Value " + money(activePaperTrade.entryValue) +
      " • Premium Entry " + money(activePaperTrade.entryPremium) +
      " • Premium Target " + money(activePaperTrade.targetPremium) +
      " • Premium SL " + money(activePaperTrade.stopLossPremium) +
      " • Underlying invalidation monitored • Paper only; no order.";
    setDashboardStatus("UPSTOX ANALYTICS", "LIVE 5-MIN SPOT + FUTURES", "PAPER POSITION • NO ORDER", "#ffb52e");
    return;
  }

  if (result.action === "PAPER_CANDIDATE") {
    const optionType = side === "BULLISH" ? "CE" : "PE";
    renderOptionBuyerCandidate(selectedOption,
      "BUY " + optionType + " • SIGNAL ONLY",
      "Signal confirmation only. No paper position, wallet debit or broker order is created.");
    $("mainEvent").textContent = "BUY " + optionType + " • SIGNAL ONLY";
    $("mainMessage").textContent = indexName + " " + optionType + " • CONFIRMED";
    $("mainDetail").textContent = (selectedOption?.strikePrice || "") +
      (selectedOption?.expiry ? " • " + selectedOption.expiry : "") +
      " • Read-only signal. Entry, target and SL monitoring are not active.";
    $("ceStatus").textContent = optionType === "CE" ? "BUY CE • SIGNAL ONLY" : "WAIT";
    $("peStatus").textContent = optionType === "PE" ? "BUY PE • SIGNAL ONLY" : "WAIT";
    $("ceEntry").textContent = $("ceTarget").textContent = $("ceSL").textContent = "--";
    $("peEntry").textContent = $("peTarget").textContent = $("peSL").textContent = "--";
    setDashboardStatus("UPSTOX ANALYTICS", "LIVE 5-MIN SPOT + FUTURES",
      "BUY " + optionType + " • SIGNAL ONLY", "#ffb52e");
    return;
  }

  $("mainEvent").textContent = "LIVE ANALYSIS • WAIT";
  $("mainMessage").textContent = "NO ENTRY • VALIDATION / CONFIRMATION PENDING";
  $("mainDetail").textContent = result.reasons.join(" • ");
  $("ceStatus").textContent = "WAIT • VALIDATION";
  $("peStatus").textContent = "WAIT • VALIDATION";
  $("ceEntry").textContent = $("ceTarget").textContent = $("ceSL").textContent = "--";
  $("peEntry").textContent = $("peTarget").textContent = $("peSL").textContent = "--";
  setDashboardStatus("UPSTOX ANALYTICS", "LIVE 5-MIN SPOT + FUTURES", "NO ENTRY • " + (result.reasons[0] || "WAITING"), "#ffb52e");
}

/* EDUCATIONAL SIGNAL */

function signalFor(x) {
  if (
    !x.macd ||
    x.e9 === null ||
    x.e20 === null ||
    x.e50 === null ||
    x.rsi === null ||
    x.adx === null ||
    x.vwap === null
  ) return null;

  if (x.adx < 15) return null;

  let bullishScore = 0;
  let bearishScore = 0;

  if (x.e9 > x.e20 && x.e20 > x.e50) bullishScore += 2;
  if (x.e9 < x.e20 && x.e20 < x.e50) bearishScore += 2;

  if (price > x.vwap) bullishScore++;
  else if (price < x.vwap) bearishScore++;

  if (x.rsi >= 53) bullishScore++;
  else if (x.rsi <= 47) bearishScore++;

  if (x.macd.hist > 0) bullishScore++;
  else if (x.macd.hist < 0) bearishScore++;

  if (x.volumeOK) {
    if (bullishScore > bearishScore) bullishScore++;
    else if (bearishScore > bullishScore) bearishScore++;
  }

  if (bullishScore >= 4 && bullishScore - bearishScore >= 2) return "BULLISH";
  if (bearishScore >= 4 && bearishScore - bullishScore >= 2) return "BEARISH";

  return null;
}

/* HISTORY */

function view() {
  return $("signalView")?.value || "BOTH";
}

function filtered() {
  const selected = view();
  if (selected === "BOTH") return eventLog;
  return eventLog.filter(x => x.type === selected);
}

function shortMessage(msg) {
  if (msg.includes("DEMO UPPER MARKER REACHED")) return "UPPER MARKER REACHED";
  if (msg.includes("DEMO LOWER MARKER REACHED")) return "LOWER MARKER REACHED";
  if (msg.includes("DEMO SCENARIO ENDED EARLY")) return "SCENARIO ENDED EARLY";
  if (msg.includes("BULLISH DEMO CONFIRMED")) return "BULLISH TREND";
  if (msg.includes("BEARISH DEMO CONFIRMED")) return "BEARISH TREND";
  if (msg.includes("No active demo")) return "NO ACTIVE DEMO";
  if (msg.includes("Dashboard reset")) return "RESET";
  if (msg.includes("DEMO TIMEFRAME CHANGED")) return "TIMEFRAME CHANGED";
  if (msg.includes("DEMO INDEX CHANGED")) return "INDEX CHANGED";
  if (msg.includes("paused")) return "PAUSED";
  if (msg.includes("resumed")) return "RESUMED";
  if (msg.includes("alerts enabled")) return "ALERTS ON";
  if (msg.includes("alerts disabled")) return "ALERTS OFF";
  return msg;
}

function getHistoryStatus(message) {
  if (message === "BULLISH TREND") return { label: "BULLISH TREND", color: "#19e65c" };
  if (message === "BEARISH TREND") return { label: "BEARISH TREND", color: "#ff3949" };
  if (message === "UPPER MARKER REACHED") return { label: "UPPER MARKER REACHED", color: "#19e65c" };
  if (message === "LOWER MARKER REACHED") return { label: "LOWER MARKER REACHED", color: "#ff3949" };
  if (message === "SCENARIO ENDED EARLY") return { label: "SCENARIO ENDED EARLY", color: "#ff9635" };
  if (message === "RESET") return { label: "RESET", color: "#159bff" };

  return { label: "INFO", color: "#159bff" };
}

function renderHistory() {
  const root = $("eventHistory");
  if (!root) return;

  root.innerHTML = "";
  const items = filtered();

  if (!items.length) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "No demo events yet.";
    root.appendChild(p);
    return;
  }

  items.slice(0, 12).forEach(x => {
    const d = document.createElement("div");
    d.className = "history-item";
    d.style.borderLeftColor = x.color;

    const status = getHistoryStatus(x.short);

    const t = document.createElement("time");
    t.textContent = x.time;

    const badge = document.createElement("span");
    badge.textContent = status.label;
    badge.style.display = "inline-block";
    badge.style.color = status.color;
    badge.style.border = "1px solid " + status.color;
    badge.style.borderRadius = "5px";
    badge.style.padding = "3px 7px";
    badge.style.fontSize = "11px";
    badge.style.fontWeight = "bold";
    badge.style.margin = "5px 0";

    const s = document.createElement("span");
    s.textContent = x.short;

    const detail = document.createElement("small");
    detail.textContent = x.detail;

    d.append(t, badge, s, detail);
    root.appendChild(d);
  });
}

function renderMain() {
  const a = filtered();

  if (!a.length) {
    $("mainEvent").textContent = "DEMO MONITORING";
    $("mainMessage").textContent = "WAITING";
    $("mainDetail").textContent = "Synthetic demo simulator is monitoring.";
    return;
  }

  const x = a[0];

  $("mainEvent").textContent = x.short;
  $("mainMessage").textContent = x.short;
  $("mainDetail").textContent = x.detail;
}

function refresh() {
  renderHistory();
  renderMain();
  updateScenarioStatus();
}

function updateAlertControl() {
  const state = $("alertState");
  const button = $("notifyBtn");
  if (!state || !button) return;

  if (!("Notification" in window)) {
    alertsEnabled = false;
    state.textContent = "N/A";
    button.title = "Browser notifications are not supported here.";
    return;
  }

  if (Notification.permission === "denied") {
    alertsEnabled = false;
    state.textContent = "BLOCKED";
    button.title = "Allow notifications for this site in Chrome site settings.";
    try { localStorage.setItem(ALERTS_STORAGE_KEY, "false"); } catch (_) {}
    return;
  }

  if (Notification.permission !== "granted") alertsEnabled = false;
  state.textContent = alertsEnabled ? "ON • APP" : "OFF";
  button.title = alertsEnabled
    ? "Browser alerts are enabled while this dashboard is running. App-closed push alerts are not configured yet."
    : "Click to enable browser notifications. They are delivered only while this dashboard is running; app-closed push alerts are not configured yet.";
}

function sendMarketNotification(title, body, tag) {
  if (!alertsEnabled || !("Notification" in window) ||
      Notification.permission !== "granted") return false;

  const options = {
    body,
    icon: "./icon-192.png",
    badge: "./icon-192.png",
    tag: tag || "ai-trade-market-alert",
    renotify: false,
    timestamp: Date.now(),
    data: { url: "./", notificationId: tag || "" }
  };

  const fallback = () => {
    try { new Notification(title, options); }
    catch (error) { console.warn("Market notification unavailable:", error); }
  };

  try {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.ready.then(registration => {
        if (registration && registration.showNotification) {
          return registration.showNotification(title, options);
        }
        fallback();
        return undefined;
      }).catch(fallback);
    } else {
      fallback();
    }
    return true;
  } catch (error) {
    fallback();
    return false;
  }
}

window.AITradeSendMarketNotification = sendMarketNotification;
window.AITradeEnableBrowserAlerts = async function () {
  if (!("Notification" in window) || Notification.permission === "denied") {
    updateAlertControl();
    return false;
  }
  let permission = Notification.permission;
  if (permission !== "granted") permission = await Notification.requestPermission();
  alertsEnabled = permission === "granted";
  try { localStorage.setItem(ALERTS_STORAGE_KEY, alertsEnabled ? "true" : "false"); } catch (_) {}
  updateAlertControl();
  if (alertsEnabled) {
    sendMarketNotification("AI TRADE ALERTS ON", "Signal notifications are enabled for this browser.", "ai-trade-alerts-enabled");
  }
  return alertsEnabled;
};

function event(msg, color, detail) {
  if (isLiveMode) return;

  const type =
    msg.includes("BULLISH") ? "BULLISH" :
    msg.includes("BEARISH") ? "BEARISH" : "GENERAL";

  eventLog.unshift({
    message: msg,
    short: shortMessage(msg),
    color,
    detail: detail || "Synthetic educational demo event",
    type,
    time: new Date().toLocaleTimeString()
  });

  if (eventLog.length > 50) eventLog.pop();

  refresh();

  sendMarketNotification("AI TRADE — DEMO", shortMessage(msg), "demo-" + Date.now());
}

/* DEMO DISPLAY */

function sideUI(s) {
  const p = s.type === "BULLISH" ? "ce" : "pe";

  $(p + "Status").textContent = s.status;
  $(p + "Entry").textContent = money(s.entry);
  $(p + "Target").textContent = money(s.target);
  $(p + "SL").textContent = money(s.sl);
}

function clearSide(p) {
  $(p + "Status").textContent = "NO SIGNAL";
  $(p + "Entry").textContent = "--";
  $(p + "Target").textContent = "--";
  $(p + "SL").textContent = "--";
}

function disableSide(p) {
  $(p + "Status").textContent = "DISABLED";
  $(p + "Entry").textContent = "--";
  $(p + "Target").textContent = "--";
  $(p + "SL").textContent = "--";
}

function marker(label, color, markerPrice = price) {
  markers.push({
    index: candles.length - 1,
    price: markerPrice,
    color,
    label
  });

  if (markers.length > 40) markers.shift();
  drawChart();
}

function startSide(type, ind) {
  if (isLiveMode || activeSide) return;

  const d = Math.max(price * 0.0012, 10);
  const entry = price;

  activeSide = {
    type,
    entry,
    target: type === "BULLISH" ? entry + d : entry - d,
    sl: type === "BULLISH" ? entry - d * 0.65 : entry + d * 0.65,
    status: type === "BULLISH" ? "BULLISH TREND" : "BEARISH TREND",
    adverse: 0
  };

  chartLevels = {
    type,
    entry: activeSide.entry,
    target: activeSide.target,
    sl: activeSide.sl,
    exit: null,
    result: "DEMO ACTIVE"
  };

  sideUI(activeSide);
  updateScenarioStatus();

  const color = type === "BULLISH" ? "#19e65c" : "#ff3949";
  const label = type === "BULLISH" ? "BULLISH TREND" : "BEARISH TREND";

  marker(label, color, candles[candles.length - 1].close);

  event(
    type + " DEMO CONFIRMED",
    color,
    "Reference " + money(entry) +
    " | Target " + money(activeSide.target) +
    " | SL " + money(activeSide.sl) +
    " | " + getTimeframeLabel()
  );

  drawChart();
}

function closeSide(reason) {
  if (isLiveMode) return;

  if (!activeSide) {
    event("No active demo scenario", "#ffd323", "No active demo.");
    return;
  }

  const s = activeSide;

  const shortReason =
    reason === "DEMO UPPER MARKER REACHED" ? "UPPER MARKER REACHED" :
    reason === "DEMO LOWER MARKER REACHED" ? "LOWER MARKER REACHED" :
    "SCENARIO ENDED EARLY";

  s.status = shortReason;
  sideUI(s);

  const color =
    shortReason === "UPPER MARKER REACHED" ? "#19e65c" :
    shortReason === "LOWER MARKER REACHED" ? "#ff3949" :
    "#ff9635";

  if (chartLevels) {
    chartLevels.exit = price;
    chartLevels.result = shortReason;
  }

  marker(shortReason, color);

  event(
    reason,
    color,
    "Reference " + money(s.entry) +
    " | Target " + money(s.target) +
    " | SL " + money(s.sl) +
    " | Exit " + money(price) +
    (shortReason === "SCENARIO ENDED EARLY" && s.earlyExitReason ? " | " + s.earlyExitReason : "") +
    " | " + getTimeframeLabel()
  );

  activeSide = null;
  waitingForFreshConfirmation = true;
  neutralTicksAfterClose = 0;
  pendingSignal = null;
  pendingSignalTicks = 0;

  updateScenarioStatus();
  drawChart();
}

function checkExit(c, x) {
  if (!activeSide || isLiveMode) return false;

  const s = activeSide;

  // Fixed target and stop-loss always take priority over an early exit.
  if (s.type === "BULLISH") {
    if (c.low <= s.sl) {
      closeSide("DEMO LOWER MARKER REACHED");
      return true;
    }

    if (c.high >= s.target) {
      closeSide("DEMO UPPER MARKER REACHED");
      return true;
    }
  } else {
    if (c.high >= s.sl) {
      closeSide("DEMO LOWER MARKER REACHED");
      return true;
    }

    if (c.low <= s.target) {
      closeSide("DEMO UPPER MARKER REACHED");
      return true;
    }
  }

  // Count independent signs that the market is reversing against the signal.
  // Evaluate only after a completed candle (checkExit is called on candle close).
  const adverseChecks = s.type === "BULLISH"
    ? [
        c.close < c.open,                         // bearish candle
        x.e9 !== null && c.close < x.e9,          // close below EMA 9
        x.e9 !== null && x.e20 !== null && x.e9 < x.e20, // EMA 9 below EMA 20
        x.vwap !== null && c.close < x.vwap,      // below VWAP
        x.rsi !== null && x.rsi < 45,             // weak RSI
        !!(x.macd && x.macd.hist < 0)             // negative MACD momentum
      ]
    : [
        c.close > c.open,                         // bullish candle
        x.e9 !== null && c.close > x.e9,          // close above EMA 9
        x.e9 !== null && x.e20 !== null && x.e9 > x.e20, // EMA 9 above EMA 20
        x.vwap !== null && c.close > x.vwap,      // above VWAP
        x.rsi !== null && x.rsi > 55,             // strong RSI against a short
        !!(x.macd && x.macd.hist > 0)             // positive MACD momentum
      ];

  const adverseVotes = adverseChecks.filter(Boolean).length;
  s.adverse = adverseVotes >= 4 ? s.adverse + 1 : 0;

  // Require confirmation on two consecutive completed candles to reduce noise.
  if (s.adverse >= 2) {
    s.earlyExitReason = "Market reversal confirmed (" + adverseVotes + "/6 checks)";
    closeSide("DEMO SCENARIO ENDED EARLY");
    return true;
  }

  return false;
}

/* EDUCATIONAL INDICATOR DISPLAY */

function setIndicatorText(id, value) {
  const node = $(id);
  if (node) node.textContent = value;
}

function updateIndicatorPanel(x) {
  const fmt = value => value === null || !Number.isFinite(value) ? "--" : money(value);
  setIndicatorText("indEma9", fmt(x.e9));
  setIndicatorText("indEma20", fmt(x.e20));
  setIndicatorText("indEma50", fmt(x.e50));
  setIndicatorText("indRsi", x.rsi == null ? "--" : x.rsi.toFixed(2));
  setIndicatorText("indMacd", !x.macd ? "--" : x.macd.hist.toFixed(4));
  setIndicatorText("indAdx", x.adx == null ? "--" : x.adx.toFixed(2));
  setIndicatorText("indVwap", fmt(x.vwap));
  setIndicatorText("indVolume", !x.volumeAvailable ? "UNAVAILABLE" : (x.volumeOK ? "ABOVE AVG" : "AT / BELOW AVG"));
  setIndicatorText("indDataType", !isLiveMode ? "SYNTHETIC DEMO" : (x.vwap !== null && x.volumeAvailable ? "SPOT + FUTURES" : "SPOT ONLY • FUTURES CHECK"));
  setIndicatorText("futureFeedHeading", String(indexName || "SELECTED INDEX").toUpperCase() + " FUTURES • VOLUME / VWAP SOURCE");
  const futuresStatus = x.futuresStatus || (futureFeedConnected ? "WAITING FOR SPOT ALIGNMENT" : "WAITING FOR FUTURES DATA");
  const closed = isLiveMode && hasFreshUpstoxMarketStatus() && upstoxMarketStatus.open === false;
  setIndicatorText("futureFeedStatus", !isLiveMode ? "DEMO SYNTHETIC VOLUME" :
    closed ? (futureFeedConnected ? "HISTORICAL • LAST SESSION " + futuresStatus : "MARKET CLOSED • HISTORICAL ONLY") :
    (futureFeedConnected ? "CONNECTED • " + futuresStatus : (futureFeedError ? "ERROR • " + futureFeedError : "WAITING")));
  setIndicatorText("futureFeedInstrument", futureTradingSymbol ? futureTradingSymbol + " • " + (futureInstrumentKey || "") : (futureInstrumentKey || "--"));
  setIndicatorText("futureFeedLastUpdate", futureReceivedAt ? new Date(futureReceivedAt).toLocaleTimeString() : "--");
  setIndicatorText("futureFeedCandles", futureCandleTotalCount ? futureCandleTotalCount + " CANDLES • " + futureVolumeCandleCount + " WITH VOLUME" : "--");
}

/* MARKET DISPLAY */

function renderIndexPriceHeader() {
  const displaySnapshot = isLiveMode
    ? window.AITradeGetIndexDisplaySnapshot?.(indexName) : null;
  const displayPrice = isLiveMode ? Number(displaySnapshot?.price) : Number(price);
  const hasDisplayPrice = Number.isFinite(displayPrice) && displayPrice > 0;
  $("indexPrice").textContent = hasDisplayPrice ? money(displayPrice) : "--";
  $("indexPrice").title = isLiveMode
    ? String(displaySnapshot?.priceLabel || "WAITING FOR VERIFIED MARKET STATUS")
    : "Synthetic chart price";

  const dailyReferenceClose = isLiveMode
    ? Number(displaySnapshot?.previousClose) : Number(startPrice);
  const hasPreviousClose = Number.isFinite(dailyReferenceClose) &&
    dailyReferenceClose > 0 && hasDisplayPrice;
  const ch = hasPreviousClose ? displayPrice - dailyReferenceClose : NaN;
  const pct = hasPreviousClose ? ch / dailyReferenceClose * 100 : NaN;

  $("indexChange").textContent = hasPreviousClose
    ? (ch >= 0 ? "▲ +" : "▼ ") + money(ch) + " (" + pct.toFixed(2) + "%)"
    : isLiveMode
      ? hasDisplayPrice ? "PREVIOUS CLOSE NOT AVAILABLE" :
        String(displaySnapshot?.priceLabel || "WAITING FOR VERIFIED MARKET STATUS")
      : "PREVIOUS CLOSE NOT AVAILABLE";
  $("indexChange").style.color = hasPreviousClose
    ? ch >= 0 ? "#19e65c" : "#ff3949" : "#ffd323";
  return { hasPreviousClose, change: ch, percent: pct, price: hasDisplayPrice ? displayPrice : null };
}

function updateMarket(x) {
  updateIndicatorPanel(x);
  $("indexName").textContent = indexName;
  const priceSummary = renderIndexPriceHeader();

  let trend;
  if (isLiveMode) {
    const confirmed = candles.filter(c => !c.provisional && !c.localLive);
    const bias = indicators(confirmed);
    const liveClose = confirmed.length ? confirmed[confirmed.length - 1].close : NaN;
    const ready = [liveClose, bias.e9, bias.e20, bias.e50, bias.rsi, bias.adx, bias.macd?.hist]
      .every(Number.isFinite) && (timeframeMinutes !== 5 || Number.isFinite(bias.vwap));
    // Non-5-minute chart bias is descriptive only. The 5-minute primary
    // strategy keeps its additional futures-VWAP confirmation requirement.
    const vwapBullish = timeframeMinutes !== 5 || liveClose > bias.vwap;
    const vwapBearish = timeframeMinutes !== 5 || liveClose < bias.vwap;
    const bullish = ready && bias.e9 > bias.e20 && bias.e20 > bias.e50 &&
      vwapBullish && bias.rsi >= 53 && bias.macd.hist > 0 && bias.adx >= 18;
    const bearish = ready && bias.e9 < bias.e20 && bias.e20 < bias.e50 &&
      vwapBearish && bias.rsi <= 47 && bias.macd.hist < 0 && bias.adx >= 18;
    trend = bullish ? "BULLISH" : bearish ? "BEARISH" : ready ? "MIXED / WAIT" : "WAIT";
  } else {
    const prev = candles[Math.max(0, candles.length - 12)].close;
    trend = price > prev ? "BULLISH" : price < prev ? "BEARISH" : "SIDEWAYS";
  }

  $("trendValue").textContent = trend;
  $("trendValue").style.color =
    trend === "BULLISH" ? "#19e65c" :
    trend === "BEARISH" ? "#ff3949" : "#ffd323";

  setMarketSymbols(trend);

  const overviewRows = isLiveMode
    ? marketOverviewIndex === indexName ? marketOverviewCandles : []
    : candles;
  const overviewDate = overviewRows.length
    ? istSessionDate(overviewRows[overviewRows.length - 1].timestamp)
    : null;
  const highLowCandles = overviewDate
    ? overviewRows.filter(row => istSessionDate(row.timestamp) === overviewDate)
    : [];
  $("dayHigh").textContent = highLowCandles.length
    ? money(Math.max(...highLowCandles.map(c => c.high))) : "--";
  $("dayLow").textContent = highLowCandles.length
    ? money(Math.min(...highLowCandles.map(c => c.low))) : "--";

  $("dayChange").textContent = priceSummary.hasPreviousClose
    ? (priceSummary.change >= 0 ? "+" : "") + money(priceSummary.change) +
      " (" + priceSummary.percent.toFixed(2) + "%)"
    : "--";
  $("lastUpdate").textContent = new Date().toLocaleTimeString();
  const marketStatusKnown = isLiveMode && hasFreshUpstoxMarketStatus();
  $("monitorStatus").textContent = !isLiveMode
    ? (paused ? "Paused" : "Demo monitoring")
    : !marketStatusKnown ? "Upstox status unverified"
    : upstoxMarketStatus.open ? (liveConnected ? "Upstox live feed" : "Live feed unavailable")
    : "Historical candles only";
  const monitorSource = $("monitorSource");
  if (monitorSource) monitorSource.textContent = !isLiveMode
    ? "Synthetic Simulator"
    : !marketStatusKnown ? "Upstox • status unverified"
    : upstoxMarketStatus.open ? "Upstox • read-only live data"
    : "Upstox • historical data";

  if (isLiveMode) updateLiveAnalysis();
  updateScenarioStatus();
}

function showNoLiveData() {
  updateIndicatorPanel({});
  $("indexName").textContent = indexName;
  $("indexPrice").textContent = "--";
  $("indexChange").textContent = "NO LIVE DATA";
  $("trendValue").textContent = "NO LIVE DATA";
  $("lastUpdate").textContent = "--";
  $("dayHigh").textContent = "--";
  $("dayLow").textContent = "--";
  $("dayChange").textContent = "--";
  $("monitorStatus").textContent = "LIVE: NO DATA";

  $("mainEvent").textContent = "LIVE NOT CONNECTED";
  $("mainMessage").textContent = "NO LIVE DATA";
  $("mainDetail").textContent = "Demo simulator is not running in this mode.";

  disableSide("ce");
  disableSide("pe");
  setMarketSymbols("SIDEWAYS");

  setDashboardStatus("UPSTOX (PLANNED) • NOT CONNECTED", "LIVE CHART UNAVAILABLE", "LIVE DATA UNAVAILABLE", "#ffb52e");
  drawChart();
}

/* CHART */

/* HOVERED CANDLE OHLC DISPLAY */
function renderChartOhlc(index) {
  const panel = $("chartOhlc");
  if (!panel || !candles.length) return;
  const selected = candles[Math.max(0, Math.min(candles.length - 1, index))];
  const previous = index > 0 ? candles[index - 1] : null;
  const fmt = value => Number(value).toLocaleString("en-IN", {
    minimumFractionDigits: 2, maximumFractionDigits: 2
  });
  const delta = previous
    ? Number(selected.close) - Number(previous.close)
    : Number(selected.close) - Number(selected.open);
  const percent = previous && Number(previous.close) !== 0
    ? delta / Number(previous.close) * 100
    : null;
  const tone = delta > 0 ? "ohlc-bullish" : delta < 0 ? "ohlc-bearish" : "ohlc-neutral";
  panel.classList.remove("ohlc-bullish", "ohlc-bearish", "ohlc-neutral");
  panel.classList.add(tone);
  const signed = (delta > 0 ? "+" : "") + fmt(delta);
  panel.innerHTML =
    '<span class="ohlc-open">O' + fmt(selected.open) + '</span>' +
    '<span class="ohlc-high">H' + fmt(selected.high) + '</span>' +
    '<span class="ohlc-low">L' + fmt(selected.low) + '</span>' +
    '<span class="ohlc-close">C' + fmt(selected.close) + '</span>' +
    '<span class="ohlc-change">' + signed +
    (percent === null ? "" : " (" + (percent > 0 ? "+" : "") + percent.toFixed(2) + "%)") +
    '</span>';
}

function level(ctx, left, w, y, color, label) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.setLineDash([7, 5]);

  ctx.beginPath();
  ctx.moveTo(left, y);
  ctx.lineTo(left + w, y);
  ctx.stroke();

  ctx.setLineDash([]);
  ctx.font = "bold 11px Arial";
  ctx.fillText(label, left + 8, Math.max(12, y - 6));
  ctx.restore();
}

let chartDrawFrame = null;

function scheduleChartDraw() {
  if (chartDrawFrame !== null) return;
  chartDrawFrame = requestAnimationFrame(() => {
    chartDrawFrame = null;
    drawChart();
  });
}

function drawChart() {
  const canvas = $("chart");
  if (!canvas) return;
  // The chart belongs to the index-detail view. Do not paint its hidden
  // legacy location before the dashboard shell is assembled or while the
  // Market Overview watchlist is on screen.
  const dashboardDetail = $("dashboardIndexDetail");
  if (!dashboardDetail || dashboardDetail.hidden) return;

  const ctx = canvas.getContext("2d");
  const r = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;

  if (!r.width || !r.height) return;

  canvas.width = r.width * dpr;
  canvas.height = r.height * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const w = r.width;
  const h = r.height;

  ctx.clearRect(0, 0, w, h);

  if (!candles.length) {
    ctx.fillStyle = "#a9c0da"; ctx.font = "bold 14px Arial"; ctx.textAlign = "center";
    ctx.fillText(isLiveMode ? "WAITING FOR UPSTOX CANDLES" : "NO DEMO CANDLES", w / 2, h / 2);
    ctx.textAlign = "left"; return;
  }

  renderChartOhlc(hoveredCandleIndex === null ? candles.length - 1 : hoveredCandleIndex);

  const L = 8;
  const R = 58;
  const T = 12;
  const B = 29;

  const cw = w - L - R;
  const ch = h - T - B;

  const vals = candles.flatMap(c => [c.high, c.low]);

  if (chartLevels) {
    vals.push(chartLevels.entry, chartLevels.target, chartLevels.sl);
    if (chartLevels.exit !== null) vals.push(chartLevels.exit);
  }

  markers.forEach(m => vals.push(m.price));

  const hi = Math.max(...vals);
  const lo = Math.min(...vals);
  const pad = Math.max((hi - lo) * 0.08, price * 0.0005);

  const mx = hi + pad;
  const mn = lo - pad;
  const range = mx - mn || 1;
  const y = v => T + (mx - v) / range * ch;
  const step = cw / candles.length;

  ctx.strokeStyle = "#15314e";
  ctx.font = "11px Arial";

  for (let i = 0; i <= 5; i++) {
    const yy = T + ch / 5 * i;

    ctx.beginPath();
    ctx.moveTo(L, yy);
    ctx.lineTo(L + cw, yy);
    ctx.stroke();

    ctx.fillStyle = "#a9c0da";
    ctx.fillText(
      Math.round(mx - range / 5 * i).toLocaleString("en-IN"),
      L + cw + 5,
      yy + 4
    );
  }

  candles.forEach((c, i) => {
    const x = L + i * step + step / 2;
    const col = c.close >= c.open ? "#16d979" : "#ff4656";

    ctx.strokeStyle = col;
    ctx.fillStyle = col;

    ctx.beginPath();
    ctx.moveTo(x, y(c.high));
    ctx.lineTo(x, y(c.low));
    ctx.stroke();

    ctx.fillRect(
      x - Math.max(1, step * 0.3),
      y(Math.max(c.open, c.close)),
      Math.max(2, step * 0.6),
      Math.max(2, y(Math.min(c.open, c.close)) - y(Math.max(c.open, c.close)))
    );
  });

  // Crosshair follows the candle under the pointer.
  if (hoveredCandleIndex !== null && chartHoverPoint) {
    const hoverX = L + hoveredCandleIndex * step + step / 2;
    ctx.save();
    ctx.strokeStyle = "#dcecff";
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(hoverX, T);
    ctx.lineTo(hoverX, T + ch);
    ctx.moveTo(L, chartHoverPoint.y);
    ctx.lineTo(L + cw, chartHoverPoint.y);
    ctx.stroke();
    ctx.restore();
  }

  if (chartLevels) {
    level(ctx, L, cw, y(chartLevels.entry), "#35a9ff", "REFERENCE " + money(chartLevels.entry));
    level(ctx, L, cw, y(chartLevels.target), "#19e65c", "TARGET " + money(chartLevels.target));
    level(ctx, L, cw, y(chartLevels.sl), "#ff3949", "SL " + money(chartLevels.sl));

    if (chartLevels.exit !== null) {
      level(ctx, L, cw, y(chartLevels.exit), "#ff9635", "EXIT " + money(chartLevels.exit));
    }

    ctx.fillStyle = "#dcecff";
    ctx.font = "bold 10px Arial";
    ctx.fillText(chartLevels.type + " • " + chartLevels.result, L + 5, T + 11);
  }

  /* CLEAR SIGNAL LABEL MARKERS */

  markers.slice(-12).forEach(m => {
    const x = L + Math.max(0, Math.min(candles.length - 1, m.index)) * step + step / 2;
    const yy = y(m.price);

    ctx.fillStyle = m.color;
    ctx.beginPath();
    ctx.arc(x, yy, 5, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = "bold 10px Arial";

    const labelWidth = ctx.measureText(m.label).width + 12;
    const labelX = Math.max(
      L,
      Math.min(x + 8, L + cw - labelWidth)
    );

    const labelY = Math.max(
      T + 15,
      Math.min(yy - 10, T + ch - 5)
    );

    ctx.fillStyle = "#071426";
    ctx.fillRect(labelX, labelY - 11, labelWidth, 16);

    ctx.strokeStyle = m.color;
    ctx.strokeRect(labelX, labelY - 11, labelWidth, 16);

    ctx.fillStyle = m.color;
    ctx.fillText(m.label, labelX + 6, labelY);
  });

  ctx.setLineDash([6, 5]);
  ctx.strokeStyle = "#35a9ff";
  ctx.beginPath();
  ctx.moveTo(L, y(price));
  ctx.lineTo(L + cw, y(price));
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = "#dcecff";
  ctx.font = "bold 11px Arial";
  const hasProvisional = isLiveMode && candles.some(c => c.provisional);
  const chartSourceLabel = !isLiveMode
    ? "SYNTHETIC DEMO • 3 SEC UPDATE"
    : (hasProvisional ? "UPSTOX OFFICIAL + PROVISIONAL LTP BAR" : "UPSTOX OFFICIAL CANDLES");
  ctx.fillText(chartSourceLabel + " • " + getTimeframeLabel(), L + 5, h - 7);
}

/* CHART CANDLE HOVER */
(function setupCandleHover() {
  const canvas = $("chart");
  if (!canvas) return;
  canvas.addEventListener("pointermove", event => {
    if (!candles.length) return;
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const left = 8;
    const right = 58;
    const plotWidth = rect.width - left - right;
    if (x < left || x > left + plotWidth) {
      hoveredCandleIndex = null;
      chartHoverPoint = null;
    } else {
      const step = plotWidth / candles.length;
      hoveredCandleIndex = Math.max(0, Math.min(candles.length - 1, Math.floor((x - left) / step)));
      chartHoverPoint = { x, y };
    }
    renderChartOhlc(hoveredCandleIndex === null ? candles.length - 1 : hoveredCandleIndex);
    drawChart();
  });
  canvas.addEventListener("pointerleave", () => {
    hoveredCandleIndex = null;
    chartHoverPoint = null;
    renderChartOhlc(candles.length - 1);
    drawChart();
  });
})();

/* RESET */

function resetDemo() {
  if (isLiveMode) return;

  activeSide = null;
  chartLevels = null;
  markers = [];
  eventLog = [];
  tickCount = 0;

  resetConfirmation();
  clearSide("ce");
  clearSide("pe");

  initChart();
  updateMarket(indicators());
  refresh();
  drawChart();

  event("Dashboard reset", "#159bff", "Synthetic demo session restarted.");
}

/* AUTOMATIC CONFIRMATION */

function processConfirmation(currentSignal, x, closedThisTick) {
  if (activeSide || closedThisTick) {
    pendingSignal = null;
    pendingSignalTicks = 0;
    return;
  }

  if (waitingForFreshConfirmation) {
    if (currentSignal === null) {
      neutralTicksAfterClose++;
      pendingSignal = null;
      pendingSignalTicks = 0;

      if (neutralTicksAfterClose >= REQUIRED_NEUTRAL_TICKS) {
        waitingForFreshConfirmation = false;
        updateScenarioStatus();
      }

      return;
    }

    neutralTicksAfterClose = 0;
    return;
  }

  if (currentSignal === null) {
    pendingSignal = null;
    pendingSignalTicks = 0;
    return;
  }

  if (pendingSignal === currentSignal) {
    pendingSignalTicks++;
  } else {
    pendingSignal = currentSignal;
    pendingSignalTicks = 1;
  }

  if (pendingSignalTicks >= REQUIRED_SIGNAL_TICKS) {
    const confirmed = pendingSignal;
    pendingSignal = null;
    pendingSignalTicks = 0;
    startSide(confirmed, x);
  }
}

/* AUTOMATIC DEMO MONITORING */

function tick() {
  if (isLiveMode || paused) return;

  const c = addCandle();
  tickCount++;

  const x = indicators();
  updateMarket(x);

  if (!candleJustClosed) {
    drawChart();
    return;
  }

  const hadPosition = !!activeSide;
  checkExit(c, x);

  const closedThisTick = hadPosition && !activeSide;
  const currentSignal = signalFor(x);

  processConfirmation(currentSignal, x, closedThisTick);
  drawChart();
}

function startDemoTimer() {
  if (!tickTimer) tickTimer = setInterval(tick, 3000);
}

function stopDemoTimer() {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

/* MODE SWITCH */

function switchToDemo() {
  window.MultiIndexPaperTrading?.stop?.();
  if (window.MultiIndexScanner) window.MultiIndexScanner.stop();
  // Preserve any open paper position while demo mode pauses live monitoring.
  if (activePaperTrade) persistPaperState();
  activePaperTrade = null;
  lastPaperEntryCandleTime = null;
  if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
  if (liveQuoteTimer) { clearInterval(liveQuoteTimer); liveQuoteTimer = null; }
  if (upstoxMarketStatusTimer) { clearInterval(upstoxMarketStatusTimer); upstoxMarketStatusTimer = null; }
  // Official exchange closing prices are read-only dashboard data. Keep their
  // refresh alive even when the chart itself is switched to synthetic DEMO mode.
  refreshOfficialIndexCloses(true);
  if (!officialIndexCloseTimer) {
    officialIndexCloseTimer = setInterval(() => refreshOfficialIndexCloses(), 30000);
  }
  upstoxMarketStatus = null; upstoxMarketExchange = null; upstoxMarketCheckedAt = 0;
  if (optionChainTimer) { clearInterval(optionChainTimer); optionChainTimer = null; }
  if (heavyweightTimer) { clearInterval(heavyweightTimer); heavyweightTimer = null; }
  if (futureCandleTimer) { clearInterval(futureCandleTimer); futureCandleTimer = null; }
  if (wsWatchdogTimer) { clearInterval(wsWatchdogTimer); wsWatchdogTimer = null; }
  if (futureCandleTimer) { clearInterval(futureCandleTimer); futureCandleTimer = null; }
  futureCandles = [];
  marketOverviewCandles = [];
  marketOverviewIndex = null;
  marketOverviewPreviousClose = null;
  marketOverviewPendingIndex = null;
  optionChainSnapshot = null;
  optionChainDisplaySnapshot = null;
  optionChainLiveSides.clear();
  optionChainLiveCells.clear();
  optionChainSelectedExpiry = "";
  optionChainExpiryIndex = indexName;
  const expiryPicker = $("optionExpirySelect");
  if (expiryPicker) {
    expiryPicker.replaceChildren();
    const waitingOption = document.createElement("option");
    waitingOption.value = "";
    waitingOption.textContent = "WAITING FOR LIVE EXPIRIES";
    expiryPicker.appendChild(waitingOption);
    expiryPicker.disabled = true;
  }
  $("optionChainStatus").textContent = "LIVE OPTION CHAIN • NOT AVAILABLE IN DEMO";
  ["optionChainPcr", "optionChainCallOi", "optionChainPutOi", "optionChainResistance",
    "optionChainSupport", "optionChainUpdated", "optionChainSpot", "optionChainStrikeCount"]
    .forEach(id => setIndicatorText(id, "--"));
  const optionRows = $("optionChainRows");
  if (optionRows) {
    optionRows.replaceChildren();
    const emptyRow = document.createElement("tr");
    const emptyCell = document.createElement("td");
    emptyCell.colSpan = 23;
    emptyCell.className = "option-chain-empty";
    emptyCell.textContent = "LIVE OPTION CHAIN IS AVAILABLE IN LIVE MODE ONLY";
    emptyRow.appendChild(emptyCell);
    optionRows.appendChild(emptyRow);
  }
  heavyweightSnapshot = null;
  setIndicatorText("heavyweightStatus", "CONNECTING");
  setIndicatorText("heavyweightBreadth", "--");
  futureFeedConnected = false;
  futureFeedError = null;
  futureInstrumentKey = null;
  futureTradingSymbol = null;
  futureReceivedAt = null;
  futureCandleTotalCount = 0;
  futureVolumeCandleCount = 0;
  if (liveWsReconnectTimer) { clearTimeout(liveWsReconnectTimer); liveWsReconnectTimer = null; }
  if (liveWs) { const socket = liveWs; liveWs = null; socket.close(); }
  liveWsConnected = false;
  lastWsConnectionAt = 0;
  lastWsTickAt = 0;
  lastAnyIndexTickAt = 0;
  lastWsMessageAt = 0;
  liveConnected = false;
  isLiveMode = false;
  stopAllIndexCoverageFeeds();
  updateLiveScopeControls();
  paused = false;
  $("headerMode").textContent = "🎓 DEMO MODE";
  $("modeStatus").textContent = "DEMO CONNECTED • SYNTHETIC DATA";
  $("modeStatus").className = "mode-status demo";
  $("liveNotice").hidden = true;
  $("demoModeBtn").classList.add("active");
  $("liveModeBtn").classList.remove("active");
  const tests = document.querySelector(".test-panel");
  if (tests) tests.hidden = false;

  activeSide = null;
  chartLevels = null;
  markers = [];
  eventLog = [];
  tickCount = 0;

  resetConfirmation();
  initChart();

  clearSide("ce");
  clearSide("pe");

  updateMarket(indicators());
  refresh();
  drawChart();

  if ($("settingsBtn")) $("settingsBtn").textContent = "⚙";

  startDemoTimer();
}

function indiaTimeParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric", month: "2-digit", day: "2-digit",
    weekday: "short", hour: "2-digit", minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    weekday: values.weekday,
    hour: Number(values.hour),
    minute: Number(values.minute)
  };
}

function currentFiveMinuteBucket(date = new Date()) {
  const parts = indiaTimeParts(date);
  const minute = Math.floor(parts.minute / 5) * 5;
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, minute) - 330 * 60 * 1000);
}

function currentSelectedCandleBucket(date = new Date(), interval = timeframeMinutes) {
  const parts = indiaTimeParts(date);
  const period = Math.max(1, Number(interval) || 5);
  const totalMinutes = parts.hour * 60 + parts.minute;
  const sessionStart = 9 * 60 + 15;
  const bucketMinute = totalMinutes >= sessionStart
    ? sessionStart + Math.floor((totalMinutes - sessionStart) / period) * period
    : Math.floor(totalMinutes / period) * period;
  const hour = Math.floor(bucketMinute / 60);
  const minute = bucketMinute % 60;
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, hour, minute) - 330 * 60 * 1000);
}

function istSessionDate(timestamp) {
  const time = Date.parse(timestamp || "");
  if (!Number.isFinite(time)) return null;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
  }).format(new Date(time));
}

function previousSessionClose(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return null;
  const latestDate = istSessionDate(rows[rows.length - 1]?.timestamp);
  if (!latestDate) return null;
  const previous = rows.filter(row => {
    const day = istSessionDate(row.timestamp);
    return day && day < latestDate && Number.isFinite(Number(row.close)) && Number(row.close) > 0;
  });
  return previous.length ? Number(previous[previous.length - 1].close) : null;
}

function validateLatestCandleFreshness(rows, interval, now = Date.now()) {
  if (!Array.isArray(rows) || !rows.length) return { valid: false, reason: "NO_CANDLES" };
  const latestTime = Date.parse(rows[rows.length - 1]?.timestamp || "");
  if (!Number.isFinite(latestTime)) return { valid: false, reason: "LATEST_CANDLE_TIMESTAMP_INVALID" };
  const ageMs = now - latestTime;
  const maxAgeMs = Math.max(10, Number(interval) * 2) * 60000;
  if (ageMs < -30000 || ageMs > maxAgeMs) {
    return { valid: false, reason: "LATEST_CANDLE_STALE", ageMs, maxAgeMs };
  }
  return { valid: true, ageMs, maxAgeMs };
}

function indianMarketSessionStatus(date = new Date()) {
  if (typeof NSEMarketCalendar === "undefined" || typeof NSEMarketCalendar.getStatus !== "function") {
    return {
      open: false,
      code: "CALENDAR_MODULE_UNAVAILABLE",
      reason: "NSE CALENDAR MODULE UNAVAILABLE • LIVE SIGNALS PAUSED"
    };
  }
  return NSEMarketCalendar.getStatus(date);
}

function marketExchangeForIndex(index = indexName) {
  return ["SENSEX", "BANKEX"].includes(String(index).toUpperCase()) ? "BSE" : "NSE";
}

// The static app is hosted on GitHub Pages; all authenticated market
// API requests must target the private Cloudflare Worker origin.
window.AITradeApiUrl = path => {
  const normalized = String(path || "").replace(/^\/+/, "");
  return new URL(normalized, LIVE_API.replace(/\/?$/, "/")).href;
};

function hasFreshUpstoxMarketStatus(now = Date.now()) {
  return Boolean(upstoxMarketStatus &&
    upstoxMarketExchange === marketExchangeForIndex() &&
    upstoxMarketCheckedAt &&
    now - upstoxMarketCheckedAt >= -30000 &&
    now - upstoxMarketCheckedAt <= 90000);
}

// Share only the currently verified exchange-status snapshot. The paper
// manager obtains and caches the other exchange status independently.
window.AITradeGetExchangeMarketStatus = exchange => {
  const normalized = String(exchange || "").toUpperCase();
  if (normalized !== upstoxMarketExchange || !hasFreshUpstoxMarketStatus()) return null;
  return { exchange: normalized, open: upstoxMarketStatus.open, receivedAt: upstoxMarketCheckedAt };
};


window.AITradeGetOfficialIndexCloseDiagnostics = () => {
  const snapshot = officialIndexCloseSnapshot;
  const receivedAt = Date.parse(snapshot?.receivedAt || "");
  const indexes = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"];
  const missing = indexes.filter(index => {
    const row = snapshot?.indices?.[index];
    return !(Number.isFinite(Number(row?.officialClose)) && Number(row.officialClose) > 0 &&
      /^\d{4}-\d{2}-\d{2}$/.test(String(row?.sessionDate || "")));
  }).map(index => ({
    index,
    reason: String(snapshot?.indices?.[index]?.fallbackError ||
      snapshot?.indices?.[index]?.source || "NO_CLOSE_RETURNED").slice(0, 100)
  }));
  const exchangeStatus = exchange => {
    const row = snapshot?.marketStatuses?.[exchange];
    return row ? { open: row.open, status: row.status } : { open: null, status: "UNKNOWN" };
  };
  return {
    loading: officialIndexCloseInFlight,
    error: officialIndexCloseLastError,
    source: snapshot?.source || null,
    receivedAt: Number.isFinite(receivedAt) ? receivedAt : null,
    matchedCloses: Number(snapshot?.matchedCloses) || 0,
    expectedCloses: Number(snapshot?.expectedCloses) || 6,
    marketStatuses: { NSE: exchangeStatus("NSE"), BSE: exchangeStatus("BSE") },
    missing
  };
};

window.AITradeGetIndexExchangeMarketStatus = index => {
  const key = String(index || "").toUpperCase();
  const exchange = ["SENSEX", "BANKEX"].includes(key) ? "BSE" : "NSE";
  const snapshot = officialIndexCloseSnapshot;
  const receivedAt = Date.parse(snapshot?.receivedAt || "");
  const age = Date.now() - receivedAt;
  const market = snapshot?.marketStatuses?.[exchange];
  if (!snapshot || !Number.isFinite(receivedAt) || age < -30000 || age > 120000 ||
      market?.exchange !== exchange || typeof market?.open !== "boolean") return null;
  return { exchange, open: market.open, status: market.status, receivedAt };
};

window.AITradeGetOfficialIndexClose = index => {
  const key = String(index || "").toUpperCase();
  const exchange = ["SENSEX", "BANKEX"].includes(key) ? "BSE" : "NSE";
  const snapshot = officialIndexCloseSnapshot;
  const receivedAt = Date.parse(snapshot?.receivedAt || "");
  const age = Date.now() - receivedAt;
  const market = snapshot?.marketStatuses?.[exchange];
  const row = snapshot?.indices?.[key];
  const price = Number(row?.officialClose);
  if (!snapshot || !Number.isFinite(receivedAt) || age < -30000 || age > 120000 ||
      market?.exchange !== exchange || market?.open !== false || !["NORMAL_CLOSE", "CLOSING_END"].includes(market?.status) ||
      !Number.isFinite(price) || price <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(String(row?.sessionDate || ""))) {
    return null;
  }
  return {
    price,
    previousClose: Number.isFinite(Number(row.previousClose)) && Number(row.previousClose) > 0
      ? Number(row.previousClose) : null,
    previousSessionDate: row.previousSessionDate || null,
    sessionDate: row.sessionDate,
    source: row.source,
    receivedAt
  };
};

window.AITradeGetIndexPrice = index => {
  const key = String(index || "").toUpperCase();
  const value = Number(coverageLastPrices[key]);
  const previousClose = Number(coveragePreviousCloses[key]);
  const receivedAt = Number(coverageLastUpdated[key]);
  return Number.isFinite(value) && value > 0 && Number.isFinite(receivedAt)
    ? {
        price: value,
        previousClose: Number.isFinite(previousClose) && previousClose > 0 ? previousClose : null,
        receivedAt
      } : null;
};

window.AITradeGetIndexDisplaySnapshot = (index, now = Date.now()) => {
  const key = String(index || "").toUpperCase();
  const timestamp = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const market = window.AITradeGetIndexExchangeMarketStatus?.(key);
  const marketOpen = market?.open === true && market.status === "NORMAL_OPEN";
  const marketClosed = market?.open === false &&
    ["NORMAL_CLOSE", "CLOSING_END"].includes(market.status);

  if (marketClosed) {
    const official = window.AITradeGetOfficialIndexClose?.(key);
    const price = Number(official?.price);
    const previousClose = Number(official?.previousClose);
    if (!Number.isFinite(price) || price <= 0) {
      return {
        price: null, previousClose: null, receivedAt: official?.receivedAt || null,
        priceLabel: "OFFICIAL CLOSE UNAVAILABLE", marketStatus: market.status
      };
    }
    return {
      price,
      previousClose: Number.isFinite(previousClose) && previousClose > 0 ? previousClose : null,
      receivedAt: official.receivedAt || null,
      sessionDate: official.sessionDate || null,
      source: official.source || "UPSTOX_OFFICIAL_DAILY_CLOSE",
      priceLabel: "OFFICIAL CLOSE",
      marketStatus: market.status
    };
  }

  if (!marketOpen) {
    return {
      price: null, previousClose: null, receivedAt: market?.receivedAt || null,
      priceLabel: "WAITING FOR VERIFIED MARKET STATUS",
      marketStatus: market?.status || "UNKNOWN"
    };
  }

  const live = window.AITradeGetIndexPrice?.(key);
  const price = Number(live?.price);
  const previousClose = Number(live?.previousClose);
  const receivedAt = Number(live?.receivedAt);
  const age = timestamp - receivedAt;
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(receivedAt) ||
      age < -30000 || age > 15000) {
    return {
      price: null, previousClose: null,
      receivedAt: Number.isFinite(receivedAt) ? receivedAt : null,
      priceLabel: "WAITING FOR FRESH LIVE QUOTE",
      marketStatus: market.status
    };
  }
  return {
    price,
    previousClose: Number.isFinite(previousClose) && previousClose > 0 ? previousClose : null,
    receivedAt,
    source: "UPSTOX_LIVE_INDEX_QUOTE",
    priceLabel: "LIVE PRICE",
    marketStatus: market.status
  };
};


function isIndianMarketSession(date = new Date()) {
  if (isLiveMode) return hasFreshUpstoxMarketStatus(date.getTime()) && upstoxMarketStatus.open === true;
  return indianMarketSessionStatus(date).open;
}

function stopIntradayLivePolling() {
  if (liveQuoteTimer) clearInterval(liveQuoteTimer);
  if (futureCandleTimer) clearInterval(futureCandleTimer);
  if (optionChainTimer) clearInterval(optionChainTimer);
  if (heavyweightTimer) clearInterval(heavyweightTimer);
  liveQuoteTimer = futureCandleTimer = optionChainTimer = heavyweightTimer = null;
}

function startIntradayLivePolling() {
  if (!isLiveMode || !isIndianMarketSession()) return;
  lastClosedFutureSnapshotAttemptAt = 0;
  if (!liveQuoteTimer) {
    refreshLiveQuote();
    liveQuoteTimer = setInterval(refreshLiveQuote, 5000);
  }
  if (!futureCandleTimer) {
    refreshSelectedIndexFutureCandles();
    futureCandleTimer = setInterval(refreshSelectedIndexFutureCandles, 300000);
  }
  if (!optionChainTimer) {
    refreshOptionChain();
    optionChainTimer = setInterval(refreshOptionChain, 60000);
  }
  if (indexName === "NIFTY" && !heavyweightTimer) {
    refreshHeavyweights();
    heavyweightTimer = setInterval(refreshHeavyweights, 120000);
  }
}

async function refreshOfficialIndexCloses(force = false) {
  if (officialIndexCloseInFlight) return;
  if (!force && Date.now() - officialIndexCloseRefreshAt < 60000) return;
  officialIndexCloseInFlight = true;
  officialIndexCloseRefreshAt = Date.now();
  try {
    const response = await fetch(LIVE_API + "/api/index-official-closes", liveRequestOptions(15000));
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload?.ok !== true || payload.provider !== "UPSTOX" ||
        !["UPSTOX_OFFICIAL_DAILY_CLOSE", "UPSTOX_OFFICIAL_DAILY_OHLC"].includes(payload.source) ||
        !payload.indices || !payload.marketStatuses) {
      throw new Error(payload?.error || "OFFICIAL_INDEX_CLOSES_UNAVAILABLE");
    }
    officialIndexCloseSnapshot = payload;
    officialIndexCloseLastError = null;
  } catch (error) {
    officialIndexCloseLastError = String(error?.message || error).slice(0, 180);
    // A failed or stale close lookup must never fall back to a 5-minute candle close.
  } finally {
    officialIndexCloseInFlight = false;
  }
}

async function refreshUpstoxMarketStatus() {
  if (!isLiveMode) return;
  const exchange = marketExchangeForIndex();
  try {
    const response = await fetch(LIVE_API + "/api/market-status?exchange=" + exchange, liveRequestOptions(12000));
    const payload = await response.json().catch(() => ({}));
    if (!isLiveMode || exchange !== marketExchangeForIndex()) return;
    if (!response.ok || payload?.ok !== true || payload.provider !== "UPSTOX" || payload.exchange !== exchange ||
        typeof payload.open !== "boolean" ||
        !["NORMAL_OPEN", "NORMAL_CLOSE", "PRE_OPEN_START", "PRE_OPEN_END", "CLOSING_START", "CLOSING_END"].includes(payload.marketStatus)) {
      throw new Error(payload?.error || "UPSTOX_MARKET_STATUS_INVALID");
    }
    const wasOpen = isIndianMarketSession();
    upstoxMarketStatus = { open: payload.open, status: payload.marketStatus };
    upstoxMarketExchange = exchange;
    upstoxMarketCheckedAt = Date.now();
    refreshOfficialIndexCloses();
    // The initial LTP request may already have completed while status was
    // pending. Apply that fresh snapshot immediately now that OPEN is verified.
    if (!payload.open) {
      coveragePendingOverviewPayload = null;
      coveragePendingOverviewAt = 0;
    }
    if (payload.open && Object.keys(coverageInstrumentKeys).length < Object.keys(COVERAGE_INDEXES).length) {
      // Resolve the six official index keys once; live prices then come from the
      // shared WebSocket. The slower REST timer below is only a recovery fallback.
      refreshAllIndexLiveQuotes();
    }
    if (!payload.open) {
      if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
      stopIntradayLivePolling();
      if (window.MultiIndexScanner) window.MultiIndexScanner.startHistorical();
      liveWsConnected = false;
      if (liveWsReconnectTimer) { clearTimeout(liveWsReconnectTimer); liveWsReconnectTimer = null; }
      if (liveWs) { const socket = liveWs; liveWs = null; try { socket.close(1000, "Upstox reports market closed"); } catch (_) {} }
      if (wsWatchdogTimer) { clearInterval(wsWatchdogTimer); wsWatchdogTimer = null; }
      $("liveConnectionState").textContent = "UPSTOX • MARKET CLOSED";
      const historicalCandleCount = candles.filter(candle => !candle.provisional && !candle.localLive).length;
      $("liveDataReceived").textContent = historicalCandleCount + " OFFICIAL " + timeframeMinutes + "-MIN CANDLES • HISTORICAL";
      $("liveLastUpdate").textContent = lastLivePollAt ? lastLivePollAt.toLocaleTimeString() : "--";
      $("mainDetail").textContent = exchange + " market status from Upstox: " + payload.marketStatus + ". WebSocket stopped; historical candles remain available.";
      $("modeStatus").textContent = "UPSTOX ANALYTICS • MARKET CLOSED";
      $("modeStatus").className = "mode-status live";
      $("chartStatus").textContent = "HISTORICAL CANDLES ONLY";
      $("dataSourceStatus").textContent = "UPSTOX • MARKET CLOSED";
      $("ceStatus").textContent = "WAIT • MARKET CLOSED";
      $("peStatus").textContent = "WAIT • MARKET CLOSED";
      $("optionChainStatus").textContent = optionChainSnapshot
        ? "MARKET CLOSED • LAST SNAPSHOT NOT LIVE"
        : "MARKET CLOSED • LIVE CHAIN PAUSED";
      setIndicatorText("heavyweightStatus", heavyweightSnapshot
        ? "HISTORICAL • LAST SNAPSHOT NOT LIVE" : "MARKET CLOSED • PAUSED");
      const scannerStatus = $("multiIndexScanStatus");
      if (scannerStatus) scannerStatus.textContent = "MARKET CLOSED • SCAN PAUSED";
      renderOptionBuyerCandidate(null, "WAIT • MARKET CLOSED", "Live option-chain monitoring pauses outside the verified Upstox session.");
      if (timeframeMinutes === 5 &&
          Date.now() - lastClosedFutureSnapshotAttemptAt >= 10 * 60 * 1000) {
        lastClosedFutureSnapshotAttemptAt = Date.now();
        refreshSelectedIndexFutureCandles();
      }
      updateScenarioStatus();
      return;
    }
    $("liveConnectionState").textContent = "UPSTOX • MARKET OPEN • CHECKING FEEDS";
    $("mainDetail").textContent = exchange + " market status confirmed OPEN by Upstox. Waiting for fresh market data and strategy confirmations.";
    // switchToLive() already starts the first chart-candle request while
    // market status is being verified. Avoid launching a duplicate request
    // when that first request is still running or has already populated the chart.
    // Retry immediately only if the first request failed or returned no data.
    if (!wasOpen && !liveRefreshInFlight && (!candles.length || !liveConnected)) {
      refreshLiveCandles();
    }
    if (!liveTimer) liveTimer = setInterval(refreshLiveCandles, 300000);
    if (window.MultiIndexScanner) window.MultiIndexScanner.start();
    startIntradayLivePolling();
    if (!wasOpen && (!liveWs || liveWs.readyState === WebSocket.CLOSED)) connectUpstoxWebSocket();
  } catch (error) {
    if (!isLiveMode || exchange !== marketExchangeForIndex()) return;
    if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
    stopIntradayLivePolling();
    if (window.MultiIndexScanner) window.MultiIndexScanner.startHistorical();
    upstoxMarketStatus = null; upstoxMarketExchange = exchange; upstoxMarketCheckedAt = 0; liveWsConnected = false;
    if (liveWsReconnectTimer) { clearTimeout(liveWsReconnectTimer); liveWsReconnectTimer = null; }
    if (liveWs) { const socket = liveWs; liveWs = null; try { socket.close(1000, "Upstox market status unavailable"); } catch (_) {} }
    if (wsWatchdogTimer) { clearInterval(wsWatchdogTimer); wsWatchdogTimer = null; }
    $("liveConnectionState").textContent = "UPSTOX STATUS UNAVAILABLE";
    $("liveDataReceived").textContent = "LAST CANDLE SNAPSHOT • STATUS UNVERIFIED";
    $("liveLastUpdate").textContent = lastLivePollAt ? lastLivePollAt.toLocaleTimeString() : "--";
    $("mainDetail").textContent = "Cannot verify " + exchange + " market status from Upstox. Live connection and signals are paused (fail-closed). " + String(error?.message || error).slice(0, 120);
    $("modeStatus").textContent = "UPSTOX ANALYTICS • STATUS UNKNOWN";
    $("chartStatus").textContent = "LIVE DATA PAUSED";
    $("dataSourceStatus").textContent = "UPSTOX • STATUS UNKNOWN";
    $("ceStatus").textContent = "WAIT • STATUS UNKNOWN";
    $("peStatus").textContent = "WAIT • STATUS UNKNOWN";
    $("optionChainStatus").textContent = "UPSTOX STATUS UNKNOWN • LIVE CHAIN PAUSED";
    setIndicatorText("heavyweightStatus", "UPSTOX STATUS UNKNOWN • PAUSED");
    const scannerStatus = $("multiIndexScanStatus");
    if (scannerStatus) scannerStatus.textContent = "UPSTOX STATUS UNKNOWN • SCAN PAUSED";
    renderOptionBuyerCandidate(null, "WAIT • STATUS UNKNOWN", "Live option-chain monitoring requires a fresh verified Upstox market status.");
  }
}


const UPSTOX_PROTO = "syntax = \"proto3\";\npackage com.upstox.marketdatafeederv3udapi.rpc.proto;\nmessage DoubleValue { double value = 1; }\nmessage LTPC { double ltp = 1; int64 ltt = 2; int64 ltq = 3; double cp = 4; DoubleValue iep = 5; DoubleValue ctsVwap = 6; }\nmessage Quote { int64 bidQ = 1; double bidP = 2; int64 askQ = 3; double askP = 4; }\nmessage MarketLevel { repeated Quote bidAskQuote = 1; }\nmessage OHLC { string interval = 1; double open = 2; double high = 3; double low = 4; double close = 5; int64 vol = 6; int64 ts = 7; }\nmessage MarketOHLC { repeated OHLC ohlc = 1; }\nmessage OptionGreeks { double delta = 1; double theta = 2; double gamma = 3; double vega = 4; double rho = 5; }\nmessage MarketFullFeed { LTPC ltpc = 1; MarketLevel marketLevel = 2; OptionGreeks optionGreeks = 3; MarketOHLC marketOHLC = 4; double atp = 5; int64 vtt = 6; double oi = 7; double iv = 8; double tbq = 9; double tsq = 10; double iep = 11; double rp = 12; int64 ieq = 13; int64 iiqTotal = 14; int64 iiqM = 15; bool casEligible = 16; }\nmessage IndexFullFeed { LTPC ltpc = 1; MarketOHLC marketOHLC = 2; }\nmessage FullFeed { oneof FullFeedUnion { MarketFullFeed marketFF = 1; IndexFullFeed indexFF = 2; } }\nmessage FirstLevelWithGreeks { LTPC ltpc = 1; Quote firstDepth = 2; OptionGreeks optionGreeks = 3; int64 vtt = 4; double oi = 5; double iv = 6; }\nenum RequestMode { ltpc = 0; full_d5 = 1; option_greeks = 2; full_d30 = 3; }\nmessage Feed { oneof FeedUnion { LTPC ltpc = 1; FullFeed fullFeed = 2; FirstLevelWithGreeks firstLevelWithGreeks = 3; } RequestMode requestMode = 4; }\nenum Type { initial_feed = 0; live_feed = 1; market_info = 2; }\nenum MarketStatus { PRE_OPEN_START = 0; PRE_OPEN_END = 1; NORMAL_OPEN = 2; NORMAL_CLOSE = 3; CLOSING_START = 4; CLOSING_END = 5; }\nmessage StatusInfo { string status = 1; int64 updatedTime = 2; }\nmessage MarketInfo { map<string, MarketStatus> segmentStatus = 1; map<string, StatusInfo> casMarketStatus = 2; map<string, StatusInfo> preOpenSessionStatus = 3; map<string, StatusInfo> expiringIndexStatus = 4; }\nmessage FeedResponse { Type type = 1; map<string, Feed> feeds = 2; int64 currentTs = 3; MarketInfo marketInfo = 4; }";
let upstoxFeedType = null;
let protobufLoadPromise = null;

// protobufjs is needed only for the live binary WebSocket feed. Load it on
// demand so a third-party CDN cannot delay the first Market Overview paint.
function ensureProtobufLibrary() {
  if (window.protobuf) return Promise.resolve(window.protobuf);
  if (protobufLoadPromise) return protobufLoadPromise;
  protobufLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://cdn.jsdelivr.net/npm/protobufjs@7.4.0/dist/protobuf.min.js";
    script.async = true;
    script.onload = () => window.protobuf
      ? resolve(window.protobuf)
      : reject(new Error("Protobuf decoder library did not initialize"));
    script.onerror = () => reject(new Error("Protobuf decoder library download failed"));
    document.head.appendChild(script);
  }).catch(error => {
    protobufLoadPromise = null;
    throw error;
  });
  return protobufLoadPromise;
}

function decodeUpstoxFeed(buffer) {
  if (!window.protobuf) throw new Error("Protobuf decoder library unavailable");
  if (!upstoxFeedType) {
    const root = protobuf.parse(UPSTOX_PROTO).root;
    upstoxFeedType = root.lookupType("com.upstox.marketdatafeederv3udapi.rpc.proto.FeedResponse");
  }
  const message = upstoxFeedType.decode(new Uint8Array(buffer));
  return upstoxFeedType.toObject(message, { longs: Number, enums: String, defaults: false, oneofs: true });
}

function updateFromWebSocketTick(ltp, timestamp, feedIndex = indexName) {
  if (!Number.isFinite(ltp) || ltp <= 0 || !isLiveMode || feedIndex !== indexName) return;
  const now = Number(timestamp) > 0 ? new Date(Number(timestamp)) : new Date();
  if (Number.isNaN(now.getTime())) return;
  const tickAge = Date.now() - now.getTime();
  // Reject delayed/out-of-order ticks so an old market update cannot move the
  // current candle backwards or refresh the live-feed watchdog falsely.
  if (isIndianMarketSession(new Date()) && (tickAge > 30000 || tickAge < -30000)) return;
  lastWsTickAt = Date.now();
  price = ltp;
  lastLivePollAt = new Date();
  liveConnected = true;
  liveWsConnected = true;
  const bucket = currentSelectedCandleBucket(now, timeframeMinutes);
  const bucketTime = bucket.toISOString();
  const latestLocal = [...candles].reverse().find(c => c.localLive && c.provisional);
  if (latestLocal && Date.parse(latestLocal.timestamp) < bucket.getTime()) {
    latestLocal.provisional = false;
    latestLocal.finalizedFromTicks = true;
  }
  let bar = candles.find(c => Date.parse(c.timestamp) === bucket.getTime());
  const latest = candles[candles.length - 1];
  if (!bar && (!latest || Date.parse(latest.timestamp) < bucket.getTime())) {
    bar = { timestamp: bucketTime, open: ltp, high: ltp, low: ltp, close: ltp, volume: 0, provisional: true, localLive: true };
    candles.push(bar);
  }
  if (bar) {
    // The official Upstox candle may already exist for the active 5-minute
    // bucket. Continue sampling it from WebSocket ticks instead of leaving
    // its displayed close frozen until the next historical-candle poll.
    bar.high = Math.max(Number(bar.high) || ltp, ltp);
    bar.low = Math.min(Number(bar.low) || ltp, ltp);
    bar.close = ltp;
    bar.provisional = true;
    bar.localLive = true;
  }
  candles = candles.slice(-110);
  // Publish the validated quote before rendering so the chart header reads
  // the exact same LTP/previous-close pair as the Market Overview card.
  coverageLastPrices[feedIndex] = ltp;
  coverageLastUpdated[feedIndex] = Date.now();
  updateMarket(indicators());
  const timeText = now.toLocaleTimeString();
  const optionSpot = $("optionChainSpot");
  const optionSpotStatus = $("optionChainSpotStatus");
  if (optionSpot) optionSpot.textContent = optionChainNumber(ltp, 2);
  if (optionSpotStatus) {
    optionSpotStatus.textContent = "LIVE • " + timeText;
    optionSpotStatus.className = "option-chain-spot-status is-live";
  }
  setCoverageCard(feedIndex, ltp, "WEBSOCKET V3 • LIVE TICK");
  $("lastUpdate").textContent = timeText;
  $("liveLastUpdate").textContent = timeText;
  $("liveConnectionState").textContent = "CONNECTED • WEBSOCKET V3";
  $("modeStatus").textContent = "UPSTOX ANALYTICS • LIVE CONNECTED";
  $("modeStatus").className = "mode-status live";
  $("dataSourceStatus").textContent = "UPSTOX ANALYTICS";
  $("chartStatus").textContent = "LIVE " + timeframeMinutes + "-MIN INDEX • WEBSOCKET";
  $("liveDataReceived").textContent = candles.length + " CANDLES • LIVE TICK";

  $("mainDetail").textContent = "Upstox WebSocket tick " + money(ltp) + " • " + timeText + ". Provisional 5-minute bar; official OHLC refreshes separately. Index volume is not supplied.";
  scheduleChartDraw();
}

async function updateOptionChainSpotFreshness() {
  const status = $("optionChainSpotStatus");
  if (!status || !status.classList.contains("is-live")) return;
  const age = Date.now() - lastWsTickAt;
  if (!lastWsTickAt || age > 60000) {
    status.textContent = "STALE • LIVE PRICE HIDDEN";
    status.className = "option-chain-spot-status is-waiting";
    const spot = $("optionChainSpot");
    if (spot) spot.textContent = "--";
  }
}
window.setInterval(updateOptionChainSpotFreshness, 5000);

async function connectUpstoxWebSocket() {
  if (!isLiveMode) return;
  const selectedIndex = indexName;
  const instrumentKey = liveIndexInstrumentKey;
  if (!instrumentKey || liveIndexInstrumentOwner !== selectedIndex) {
    $("liveConnectionState").textContent = "WAITING FOR " + selectedIndex + " INSTRUMENT KEY";
    return;
  }
  if (!isIndianMarketSession(new Date())) {
    $("liveConnectionState").textContent = hasFreshUpstoxMarketStatus() && upstoxMarketStatus.open === false
      ? "MARKET CLOSED • HISTORICAL CANDLES ONLY"
      : "UPSTOX STATUS UNKNOWN • WEBSOCKET PAUSED";
    return;
  }
  // One long-lived connection carries all six index instruments. Switching the
  // selected chart must not tear down this shared market-data stream.
  if (liveWsReconnectTimer || liveWsAuthInFlight) return;
  if (liveWs && (liveWs.readyState === WebSocket.OPEN || liveWs.readyState === WebSocket.CONNECTING)) return;
  liveWsAuthInFlight = true;
  try {
    $("liveConnectionState").textContent = "PREPARING LIVE FEED DECODER";
    await ensureProtobufLibrary();
    if (!isLiveMode || indexName !== selectedIndex ||
        liveIndexInstrumentOwner !== selectedIndex || liveIndexInstrumentKey !== instrumentKey) return;
    $("liveConnectionState").textContent = "CONNECTING SERVER-SIDE MARKET FEED";
    const relayUrl = new URL(LIVE_API + "/api/market-feed/socket");
    relayUrl.protocol = relayUrl.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(relayUrl.toString());
    socket.binaryType = "arraybuffer";
    liveWs = socket;
    liveWsConnectStartedAt = Date.now();
    if (liveWsHandshakeTimer) clearTimeout(liveWsHandshakeTimer);
    const handshakeTimer = setTimeout(() => {
      if (liveWsHandshakeTimer === handshakeTimer) liveWsHandshakeTimer = null;
      if (socket !== liveWs || socket.readyState !== WebSocket.CONNECTING) return;
      $("liveConnectionState").textContent = "WEBSOCKET HANDSHAKE TIMEOUT • RECONNECTING";
      $("mainDetail").textContent = "Browser-to-server WebSocket did not complete its handshake within 20 seconds. Closing the stuck connection so the automatic reconnect can create a fresh six-index stream.";
      try { socket.close(4001, "BROWSER_HANDSHAKE_TIMEOUT"); } catch (_) {}
    }, 20000);
    liveWsHandshakeTimer = handshakeTimer;
    liveWsInstrumentKey = instrumentKey;
    liveWsIndex = selectedIndex;
    socket.onopen = () => {
      if (socket !== liveWs || !isLiveMode) return;
      if (liveWsHandshakeTimer) clearTimeout(liveWsHandshakeTimer);
      liveWsHandshakeTimer = null;
      liveWsConnectStartedAt = 0;
      liveWsConnected = true;
      lastWsTickAt = 0;
      lastAnyIndexTickAt = 0;
      lastWsMessageAt = Date.now();
      lastWsConnectionAt = Date.now();
      wsMessageCount = 0;
      wsLastFeedKey = "";
      liveWsRetryDelay = 3000;
      liveWsIndex = indexName;
      liveWsInstrumentKey = liveIndexInstrumentOwner === indexName ? liveIndexInstrumentKey : null;
      $("liveConnectionState").textContent = "WEBSOCKET CONNECTED • SUBSCRIBING SIX INDEXES";
      $("mainDetail").textContent = "Upstox V3 shared WebSocket connected. Subscribing all resolved index instruments; chart selection will not interrupt the stream.";
      if (wsWatchdogTimer) clearInterval(wsWatchdogTimer);
      wsWatchdogTimer = setInterval(() => {
        if (!isLiveMode || !liveWs || liveWs.readyState !== WebSocket.OPEN) return;
        if (!isIndianMarketSession(new Date())) return;
        const lastValidActivity = lastAnyIndexTickAt || lastWsConnectionAt;
        if (lastValidActivity && Date.now() - lastValidActivity > 60000) {
          liveWsConnected = false;
          $("liveConnectionState").textContent = "STALE MULTI-INDEX STREAM • RECONNECTING";
          $("mainDetail").textContent = "No fresh LTPC tick received from any subscribed index for 60 seconds. Reconnecting the shared feed; official candle polling remains separate and stale ticks cannot create signals.";
          try { liveWs.close(); } catch (_) {}
        }
      }, 5000);
      liveWsSubscribedKeys = new Set();
      subscribeAvailableIndexFeeds(socket);
      subscribeOptionChainFeeds(socket);
    };
    socket.onmessage = async event => {
      try {
        const buffer = event.data instanceof Blob ? await event.data.arrayBuffer() : event.data;
        if (socket !== liveWs || !isLiveMode) return;
        const decoded = decodeUpstoxFeed(buffer);
        lastWsMessageAt = Date.now();
        wsMessageCount++;
        const feeds = decoded?.feeds || {};
        const feedKeys = Object.keys(feeds);
        wsLastFeedKey = feedKeys.slice(0, 3).join(", ") || "NO INSTRUMENT KEY IN MESSAGE";
        const activeIndex = indexName;
        const activeInstrumentKey = liveIndexInstrumentOwner === activeIndex ? liveIndexInstrumentKey : null;
        let validTicks = 0;
        for (const [index, key] of Object.entries(coverageInstrumentKeys)) {
          const feed = feeds[key];
          const ltpc = feed?.ltpc ||
            feed?.fullFeed?.indexFF?.ltpc ||
            feed?.fullFeed?.marketFF?.ltpc ||
            feed?.firstLevelWithGreeks?.ltpc;
          const ltp = Number(ltpc?.ltp);
          if (!Number.isFinite(ltp) || ltp <= 0) continue;
          const tickTime = Number(ltpc.ltt) > 0 ? Number(ltpc.ltt) : Date.now();
          const age = Date.now() - tickTime;
          if (age > 30000 || age < -30000) continue;
          validTicks++;
          lastAnyIndexTickAt = Date.now();
          coverageLastPrices[index] = ltp;
          const previousClose = Number(ltpc?.cp);
          if (Number.isFinite(previousClose) && previousClose > 0) {
            coveragePreviousCloses[index] = previousClose;
          }
          coverageLastUpdated[index] = Date.now();
          if (index === activeIndex && key === activeInstrumentKey) {
            updateFromWebSocketTick(ltp, ltpc.ltt, activeIndex);
          } else {
            setCoverageCard(index, ltp, "WEBSOCKET V3 • LIVE TICK");
          }
        }
        let optionTicksUpdated = 0;
        for (const [instrumentKey, feed] of Object.entries(feeds)) {
          if (!optionChainLiveSides.has(instrumentKey)) continue;
          const ltpc = feed?.ltpc || feed?.fullFeed?.marketFF?.ltpc ||
            feed?.fullFeed?.indexFF?.ltpc || feed?.firstLevelWithGreeks?.ltpc;
          if (updateOptionChainLivePrice(instrumentKey, ltpc)) optionTicksUpdated++;
        }
        if (optionTicksUpdated && indexName === "NIFTY" && timeframeMinutes === 5) {
          updateLiveAnalysis();
        }
        // Keep the selected chart responsive even if its chart instrument key
        // is not yet present in the six-index overview subscription map. Do not
        // skip it just because a different index happened to tick in this packet.
        const selectedKeyIsInOverview = Object.entries(coverageInstrumentKeys)
          .some(([index, key]) => index === activeIndex && key === activeInstrumentKey);
        if (activeInstrumentKey && !selectedKeyIsInOverview && feeds[activeInstrumentKey]) {
          const feed = feeds[activeInstrumentKey];
          const ltpc = feed?.ltpc || feed?.fullFeed?.indexFF?.ltpc ||
            feed?.fullFeed?.marketFF?.ltpc || feed?.firstLevelWithGreeks?.ltpc;
          const ltp = Number(ltpc?.ltp);
          const previousClose = Number(ltpc?.cp);
          const tickTime = Number(ltpc?.ltt) > 0 ? Number(ltpc.ltt) : Date.now();
          const age = Date.now() - tickTime;
          if (Number.isFinite(ltp) && ltp > 0 && age <= 30000 && age >= -30000) {
            if (Number.isFinite(previousClose) && previousClose > 0) {
              coveragePreviousCloses[activeIndex] = previousClose;
            }
            lastAnyIndexTickAt = Date.now();
            updateFromWebSocketTick(ltp, ltpc.ltt, activeIndex);
            validTicks++;
          }
        }
        liveWsIndex = activeIndex;
        liveWsInstrumentKey = activeInstrumentKey;
        if (validTicks) {
          // Re-render Market Overview immediately on the same validated WebSocket
          // tick batch that updates the selected chart. This avoids the 3-second UI poll delay.
          window.AITradeRefreshDashboardOverview?.();
          window.dispatchEvent(new Event("ai-trade-index-quotes-updated"));
          $("liveConnectionState").textContent = "WEBSOCKET V3 • MULTI-INDEX ACTIVE";
        } else {
          $("liveConnectionState").textContent = "WEBSOCKET STREAM ACTIVE • WAITING FOR INDEX TICKS";
          $("mainDetail").textContent = "Upstox V3 binary messages received: " + wsMessageCount +
            " • Feed keys: " + wsLastFeedKey + " • Waiting for fresh LTPC updates from subscribed indexes.";
        }
      } catch (error) {
        $("liveConnectionState").textContent = "WEBSOCKET DECODE ERROR";
        $("mainDetail").textContent = "Upstox V3 feed decode error: " + String(error?.message || error).slice(0, 180);
      }
    };
    socket.onerror = () => {
      if (socket !== liveWs || !isLiveMode) return;
      liveWsConnected = false;
      $("liveConnectionState").textContent = "WEBSOCKET ERROR • CHECKING CLOSE";
      $("mainDetail").textContent = "Browser WebSocket reported a network or handshake error. Waiting for close code/reason; official candle polling continues separately.";
    };
    socket.onclose = event => {
      if (socket !== liveWs) return;
      if (liveWsHandshakeTimer) clearTimeout(liveWsHandshakeTimer);
      liveWsHandshakeTimer = null;
      liveWsConnectStartedAt = 0;
      liveWsConnected = false;
      liveWs = null;
      liveWsInstrumentKey = null;
      liveWsIndex = null;
      lastWsConnectionAt = 0;
      lastAnyIndexTickAt = 0;
      if (wsWatchdogTimer) { clearInterval(wsWatchdogTimer); wsWatchdogTimer = null; }
      if (!isLiveMode) return;
      const closeCode = Number(event?.code) || 0;
      const closeReason = String(event?.reason || "").slice(0, 120);
      if (!isIndianMarketSession(new Date())) {
        $("liveConnectionState").textContent = "MARKET CLOSED • WEBSOCKET IDLE";
        $("mainDetail").textContent = "Upstox WebSocket closed outside the Indian market session. Historical/official candle polling remains available; automatic WebSocket retries are paused.";
        return;
      }
      $("liveConnectionState").textContent = "WEBSOCKET CLOSED • " + closeCode + " • RETRYING";
      $("mainDetail").textContent = "WebSocket closed • code " + closeCode +
        " • reason " + (closeReason || "not supplied") +
        " • messages received " + wsMessageCount +
        " • last feed key " + (wsLastFeedKey || "--") +
        ". Requesting a fresh authenticated server-side six-index feed connection.";
      if (liveWsReconnectTimer) clearTimeout(liveWsReconnectTimer);
      liveWsReconnectTimer = setTimeout(() => {
        liveWsReconnectTimer = null;
        connectUpstoxWebSocket();
      }, liveWsRetryDelay);
      liveWsRetryDelay = Math.min(liveWsRetryDelay * 2, 30000);
    };
  } catch (error) {
    if (!isLiveMode) return;
    liveWsConnected = false;
    $("liveConnectionState").textContent = "WEBSOCKET AUTH ERROR • RETRYING";
    $("mainDetail").textContent = "Server-side market-feed connection failed: " + String(error?.message || error).slice(0, 180);
    if (liveWsReconnectTimer) clearTimeout(liveWsReconnectTimer);
    liveWsReconnectTimer = setTimeout(() => {
      liveWsReconnectTimer = null;
      connectUpstoxWebSocket();
    }, liveWsRetryDelay);
    liveWsRetryDelay = Math.min(liveWsRetryDelay * 2, 30000);
  } finally {
    liveWsAuthInFlight = false;
  }
}

async function refreshSelectedIndexOverviewCandles(selectedIndex = indexName) {
  if (!isLiveMode || selectedIndex !== indexName || timeframeMinutes === 5) return;
  if (marketOverviewInFlight) {
    marketOverviewPendingIndex = selectedIndex;
    return;
  }
  marketOverviewInFlight = true;
  try {
    const query = new URLSearchParams({ index: selectedIndex, interval: "5" });
    const response = await fetch(LIVE_API + "/api/index-candles?" + query.toString(), liveRequestOptions(18000));
    const payload = await response.json().catch(() => ({}));
    if (!isLiveMode || indexName !== selectedIndex || timeframeMinutes === 5) return;
    if (!response.ok || payload?.ok !== true || payload.provider !== "UPSTOX" ||
        payload.index !== selectedIndex || Number(payload.interval) !== 5 ||
        !Array.isArray(payload.data?.data?.candles) || !payload.instrumentKey) {
      throw new Error(payload?.error || selectedIndex + " 5-minute session reference unavailable");
    }
    const validation = window.MultiMarketConfig?.validateCandleSnapshot(payload, payload.instrumentKey, 5);
    if (!validation?.valid) throw new Error(validation?.reason || "SESSION_REFERENCE_NOT_VALIDATED");
    const sessionFilter = window.MultiIndexScanner?.isRegularCashSessionCandle;
    if (typeof sessionFilter !== "function") throw new Error("REGULAR_SESSION_FILTER_NOT_READY");
    const rows = payload.data.data.candles.map(row => ({
      timestamp: row[0], open: Number(row[1]), high: Number(row[2]),
      low: Number(row[3]), close: Number(row[4]), volume: Number(row[5]) || 0
    })).filter(row =>
      typeof row.timestamp === "string" && Number.isFinite(Date.parse(row.timestamp)) &&
      sessionFilter(row.timestamp, 5) &&
      [row.open, row.high, row.low, row.close, row.volume].every(Number.isFinite) &&
      row.open > 0 && row.high >= Math.max(row.open, row.close) &&
      row.low <= Math.min(row.open, row.close) && row.high >= row.low && row.volume >= 0
    ).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    if (rows.length < 60 || indexName !== selectedIndex || timeframeMinutes === 5) {
      throw new Error("SESSION_REFERENCE_CANDLE_COUNT_OR_SCOPE_INVALID");
    }
    if (isIndianMarketSession() && !validateLatestCandleFreshness(rows, 5).valid) {
      throw new Error("SESSION_REFERENCE_CANDLES_STALE");
    }
    marketOverviewCandles = rows;
    marketOverviewIndex = selectedIndex;
    marketOverviewPreviousClose = previousSessionClose(rows) || 0;
    updateMarket(indicators());
  } catch (_) {
    if (isLiveMode && indexName === selectedIndex && timeframeMinutes !== 5) {
      marketOverviewCandles = [];
      marketOverviewIndex = null;
      marketOverviewPreviousClose = null;
      $("dayHigh").textContent = "--";
      $("dayLow").textContent = "--";
      $("indexChange").textContent = "PREVIOUS CLOSE NOT AVAILABLE";
      $("dayChange").textContent = "--";
    }
  } finally {
    marketOverviewInFlight = false;
    if (marketOverviewPendingIndex) {
      const next = marketOverviewPendingIndex;
      marketOverviewPendingIndex = null;
      queueMicrotask(() => refreshSelectedIndexOverviewCandles(next));
    }
  }
}


// Independent 5-minute coverage feeds for all six indexes. These feeds never
// change the selected chart; each index loads concurrently and updates its own card.
const COVERAGE_INDEXES = {
  NIFTY: { price: "coverageNiftyPrice", state: "coverageNiftyState" },
  BANKNIFTY: { price: "coverageBankniftyPrice", state: "coverageBankniftyState" },
  FINNIFTY: { price: "coverageFinniftyPrice", state: "coverageFinniftyState" },
  MIDCPNIFTY: { price: "coverageMidcpniftyPrice", state: "coverageMidcpniftyState" },
  SENSEX: { price: "coverageSensexPrice", state: "coverageSensexState" },
  BANKEX: { price: "coverageBankexPrice", state: "coverageBankexState" }
};
let coverageFeedTimer = null;
let coverageQuoteTimer = null;
let coverageRefreshInFlight = false;
let coverageQuoteInFlight = false;
let coverageInstrumentKeys = {};
let coverageLastPrices = {};
let coverageLastUpdated = {};
let coveragePreviousCloses = {};
let coveragePendingOverviewPayload = null;
let coveragePendingOverviewAt = 0;

function subscribeAvailableIndexFeeds(socket = liveWs) {
  if (!socket || socket !== liveWs || socket.readyState !== WebSocket.OPEN) return;
  const keys = [...new Set([
    ...Object.values(coverageInstrumentKeys),
    liveIndexInstrumentKey
  ].filter(key => typeof key === "string" && key.length > 0))].slice(0, 6);
  const missing = keys.filter(key => !liveWsSubscribedKeys.has(key));
  if (!missing.length) return;
  const subscription = {
    guid: "ai-trade-darshan-" + Date.now(),
    method: "sub",
    data: { mode: "ltpc", instrumentKeys: missing }
  };
  socket.send(new TextEncoder().encode(JSON.stringify(subscription)));
  for (const key of missing) liveWsSubscribedKeys.add(key);
}

function subscribeOptionChainFeeds(socket = liveWs) {
  if (!socket || socket !== liveWs || socket.readyState !== WebSocket.OPEN) return;
  const contracts = optionChainSnapshot?.contractRows || [];
  const keys = [...new Set(contracts.flatMap(row => [
    row.call?.instrumentKey, row.put?.instrumentKey
  ]).filter(key => typeof key === "string" &&
    /^(NSE|BSE)_FO\|[A-Za-z0-9 _.-]{2,100}$/.test(key)))];
  const missing = keys.filter(key => !liveWsSubscribedKeys.has(key));
  for (let offset = 0; offset < missing.length; offset += 250) {
    const batch = missing.slice(offset, offset + 250);
    const subscription = {
      guid: "ai-trade-darshan-options-" + Date.now() + "-" + offset,
      method: "sub",
      data: { mode: "ltpc", instrumentKeys: batch }
    };
    socket.send(new TextEncoder().encode(JSON.stringify(subscription)));
    for (const key of batch) liveWsSubscribedKeys.add(key);
  }
}

function setCoverageCard(index, value, status) {
  const ids = COVERAGE_INDEXES[index];
  if (!ids) return;
  const priceNode = $(ids.price);
  const stateNode = $(ids.state);
  if (priceNode && value != null && Number.isFinite(Number(value)) && Number(value) > 0) {
    priceNode.textContent = money(Number(value));
  }
  if (stateNode && status) stateNode.textContent = status;
}

async function refreshAllIndexCoverage() {
  // Candle history is owned by the paced multi-index scanner. Do not launch
  // six duplicate candle requests here; the dashboard cards use one batch LTP call.
  if (!isLiveMode) return;
  const status = $("indexCoverageStatus");
  if (status) status.textContent = "WAITING FOR SIX-INDEX BATCH QUOTES";
}

function applyAllIndexLiveQuotePayload(payload) {
  let updated = 0;
  for (const index of Object.keys(COVERAGE_INDEXES)) {
    const quote = payload.indices[index] || {};
    const ltp = Number(quote.lastPrice);
    if (Number.isFinite(ltp) && ltp > 0) {
      if (quote.instrumentKey) coverageInstrumentKeys[index] = String(quote.instrumentKey);
      coverageLastPrices[index] = ltp;
      const previousClose = Number(quote.previousClose);
      if (Number.isFinite(previousClose) && previousClose > 0) {
        coveragePreviousCloses[index] = previousClose;
      }
      coverageLastUpdated[index] = Date.parse(payload.receivedAt || "") || Date.now();
      setCoverageCard(index, ltp, "UPSTOX • LIVE LTP");
      updated++;
    } else {
      const state = $(COVERAGE_INDEXES[index].state);
      if (state && !String(state.textContent).includes("CANDLES READY")) {
        state.textContent = "UPSTOX • QUOTE PENDING";
      }
    }
  }
  const status = $("indexCoverageStatus");
  if (status) status.textContent = updated + "/6 INDEX LIVE QUOTES";
  // REST recovery quotes must refresh the selected chart header immediately,
  // using the same LTP and previous close just written to the overview cards.
  if (coverageLastPrices[indexName] && Number.isFinite(coverageLastUpdated[indexName])) {
    renderIndexPriceHeader();
  }
  // Refresh all six dashboard cards from the validated shared quote snapshot.
  window.AITradeRefreshDashboardOverview?.();
  window.dispatchEvent(new Event("ai-trade-index-quotes-updated"));
  subscribeAvailableIndexFeeds();
}

async function refreshAllIndexLiveQuotes() {
  if (!isLiveMode || coverageQuoteInFlight) return;

  // Start the six-index LTP request alongside the market-status request.
  // Until the selected exchange is verified OPEN, hold the response without
  // labelling it live. This removes a serial round trip without weakening the
  // verified-session gate on displayed live quotes or signal generation.
  const statusFresh = hasFreshUpstoxMarketStatus();
  const marketOpen = statusFresh && upstoxMarketStatus.open === true;
  const marketClosed = statusFresh && upstoxMarketStatus.open === false;
  const now = Date.now();

  if (marketClosed) {
    coveragePendingOverviewPayload = null;
    coveragePendingOverviewAt = 0;
    return;
  }

  if (marketOpen && coveragePendingOverviewPayload &&
      now - coveragePendingOverviewAt >= 0 && now - coveragePendingOverviewAt <= 15000) {
    const pending = coveragePendingOverviewPayload;
    coveragePendingOverviewPayload = null;
    coveragePendingOverviewAt = 0;
    applyAllIndexLiveQuotePayload(pending);
    return;
  }

  // Prefer the shared WebSocket when every subscribed index has fresh ticks.
  // REST remains a recovery path for a missing/stale index feed or a dropped socket.
  if (marketOpen && liveWs && liveWs.readyState === WebSocket.OPEN) {
    const allIndexesFresh = Object.keys(COVERAGE_INDEXES).every(index => {
      const receivedAt = Number(coverageLastUpdated[index]);
      const age = now - receivedAt;
      return Number.isFinite(receivedAt) && age >= -30000 && age <= 60000;
    });
    if (allIndexesFresh) return;
  }

  // Avoid duplicate prefetches while a just-arrived snapshot is waiting for
  // the market-status response that is already in flight.
  if (!marketOpen && coveragePendingOverviewPayload &&
      now - coveragePendingOverviewAt >= 0 && now - coveragePendingOverviewAt <= 15000) return;

  coverageQuoteInFlight = true;
  try {
    const response = await fetch(LIVE_API + "/api/index-overview", liveRequestOptions(10000));
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload?.ok !== true || payload.provider !== "UPSTOX" || !payload.indices) {
      throw new Error(payload?.details || payload?.error || "BATCH INDEX QUOTES UNAVAILABLE");
    }

    if (!hasFreshUpstoxMarketStatus() || upstoxMarketStatus.open !== true) {
      coveragePendingOverviewPayload = payload;
      coveragePendingOverviewAt = Date.now();
      const status = $("indexCoverageStatus");
      if (status) status.textContent = "QUOTES READY • VERIFYING MARKET STATUS";
      return;
    }

    coveragePendingOverviewPayload = null;
    coveragePendingOverviewAt = 0;
    applyAllIndexLiveQuotePayload(payload);
  } catch (error) {
    // During initial startup a failed speculative prefetch must not replace
    // the more useful market-status / candle diagnostics.
    if (hasFreshUpstoxMarketStatus() && upstoxMarketStatus.open === true) {
      $("indexCoverageStatus").textContent = "BATCH QUOTES UNAVAILABLE";
      for (const index of Object.keys(COVERAGE_INDEXES)) {
        const node = $(COVERAGE_INDEXES[index].state);
        if (node && node.textContent === "UPSTOX • LIVE LTP") node.textContent = "UPSTOX • LAST CANDLE";
      }
    }
  } finally {
    coverageQuoteInFlight = false;
  }
}

function startAllIndexCoverageFeeds() {
  if (coverageFeedTimer) clearInterval(coverageFeedTimer);
  if (coverageQuoteTimer) clearInterval(coverageQuoteTimer);
  coverageInstrumentKeys = {};
  coverageLastPrices = {};
  coverageLastUpdated = {};
  coveragePreviousCloses = {};
  coveragePendingOverviewPayload = null;
  coveragePendingOverviewAt = 0;
  for (const index of Object.keys(COVERAGE_INDEXES)) {
    setCoverageCard(index, null, "LOADING WITH ALL INDEXES");
  }
  // Kick off the single six-index quote request immediately, not after the
  // first 3-second interval or after individual candle requests finish.
  refreshAllIndexLiveQuotes();
  // REST fallback only; normal live updates arrive over the shared WebSocket.
  coverageQuoteTimer = setInterval(refreshAllIndexLiveQuotes, 30000);
}

function stopAllIndexCoverageFeeds() {
  if (coverageFeedTimer) { clearInterval(coverageFeedTimer); coverageFeedTimer = null; }
  if (coverageQuoteTimer) { clearInterval(coverageQuoteTimer); coverageQuoteTimer = null; }
  coverageInstrumentKeys = {};
  coverageLastPrices = {};
  coverageLastUpdated = {};
}

async function refreshLiveCandles() {
  if (!isLiveMode) return;
  if (liveRefreshInFlight) {
    liveRefreshPending = true;
    return;
  }
  liveRefreshInFlight = true;
  const selectedIndex = indexName;
  const selectedInterval = timeframeMinutes;
  try {
    const query = new URLSearchParams({ index: selectedIndex, interval: String(selectedInterval) });
    const response = await fetch(LIVE_API + "/api/index-candles?" + query.toString(), liveRequestOptions(18000));
    const payload = await response.json().catch(() => ({}));
    if (!isLiveMode || indexName !== selectedIndex || timeframeMinutes !== selectedInterval) return;
    if (!response.ok || payload?.ok !== true || payload.provider !== "UPSTOX" ||
        payload.index !== selectedIndex || Number(payload.interval) !== selectedInterval ||
        !Array.isArray(payload.data?.data?.candles)) {
      throw new Error(payload?.details || payload?.error || selectedIndex + " " + selectedInterval + "-minute candle feed unavailable");
    }
    const validation = window.MultiMarketConfig?.validateCandleSnapshot(
      payload, payload.instrumentKey, selectedInterval
    );
    if (!validation?.valid) {
      throw new Error(validation?.reason || selectedIndex + " candle snapshot failed freshness validation");
    }
    const sessionFilter = window.MultiIndexScanner?.isRegularCashSessionCandle;
    if (typeof sessionFilter !== "function") throw new Error("REGULAR_SESSION_FILTER_NOT_READY");
    const parsed = payload.data.data.candles.map(row => ({
      timestamp: row[0], open: Number(row[1]), high: Number(row[2]),
      low: Number(row[3]), close: Number(row[4]), volume: Number(row[5]) || 0,
      provisional: false, localLive: false
    })).filter(c =>
      typeof c.timestamp === "string" && Number.isFinite(Date.parse(c.timestamp)) &&
      sessionFilter(c.timestamp, selectedInterval) &&
      [c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite) &&
      c.open > 0 && c.high >= Math.max(c.open, c.close) &&
      c.low <= Math.min(c.open, c.close) && c.high >= c.low && c.volume >= 0
    ).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const unique = [];
    const seen = new Set();
    for (const candle of parsed) {
      const key = Date.parse(candle.timestamp);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(candle);
    }
    if (unique.length < 60) throw new Error("Insufficient validated " + selectedIndex + " candles for " + selectedInterval + "m analysis");
    if (indexName !== selectedIndex || timeframeMinutes !== selectedInterval) return;
    if (isIndianMarketSession() && !validateLatestCandleFreshness(unique, selectedInterval).valid) {
      throw new Error("LATEST " + selectedIndex + " " + selectedInterval + "-MIN CANDLE STALE");
    }
    startPrice = previousSessionClose(unique) || 0;
    if (selectedInterval === 5) {
      marketOverviewCandles = unique;
      marketOverviewIndex = selectedIndex;
      marketOverviewPreviousClose = previousSessionClose(unique) || 0;
    } else {
      marketOverviewCandles = [];
      marketOverviewIndex = null;
      marketOverviewPreviousClose = null;
    }
    candles = unique.slice(-110);
    price = candles[candles.length - 1].close;
    liveIndexInstrumentKey = String(payload.instrumentKey || "");
    liveIndexInstrumentOwner = selectedIndex;
    if (!liveIndexInstrumentKey) throw new Error("INDEX INSTRUMENT KEY MISSING");
    liveWsInstrumentKey = liveIndexInstrumentKey;
    liveWsIndex = selectedIndex;
    subscribeAvailableIndexFeeds();
    liveConnected = true;
    lastLivePollAt = new Date(payload.receivedAt);
    $("indexName").textContent = selectedIndex;
    $("liveConnectionState").textContent = "CANDLES CONNECTED • " + selectedIndex;
    $("liveDataReceived").textContent = candles.length + " OFFICIAL " + selectedInterval + "-MIN CANDLES";
    $("liveLastUpdate").textContent = lastLivePollAt.toLocaleTimeString();
    $("indexCoverageStatus").textContent = selectedIndex + " • LIVE CANDLES";
    if (selectedIndex === "NIFTY") {
      $("coverageNiftyPrice").textContent = money(price);
      $("coverageNiftyState").textContent = "UPSTOX OFFICIAL " + selectedInterval + "-MIN CANDLES";
    }
    const exchangeOpen = isIndianMarketSession();
    $("dataSourceStatus").textContent = exchangeOpen ? "UPSTOX ANALYTICS" :
      upstoxMarketStatus?.open === false ? "UPSTOX • MARKET CLOSED" : "UPSTOX • STATUS UNKNOWN";
    $("chartStatus").textContent = exchangeOpen ? "LIVE " + selectedInterval + "-MIN CANDLES" :
      upstoxMarketStatus?.open === false ? "HISTORICAL CANDLES ONLY" : "LIVE DATA PAUSED";
    $("modeStatus").textContent = exchangeOpen ? "UPSTOX ANALYTICS • " + selectedIndex + " CONNECTED" :
      upstoxMarketStatus?.open === false ? "UPSTOX ANALYTICS • MARKET CLOSED" : "UPSTOX ANALYTICS • STATUS UNKNOWN";
    $("modeStatus").className = "mode-status live";
    if (!exchangeOpen) $("liveConnectionState").textContent =
      upstoxMarketStatus?.open === false ? "UPSTOX • MARKET CLOSED" : "UPSTOX STATUS UNAVAILABLE";
    if (selectedIndex !== "NIFTY") liveAnalysisResult = null;
    const optionHeading = $("optionChainPanel")?.querySelector("h2");
    if (optionHeading) optionHeading.textContent = selectedIndex + " OPTION CHAIN • OI / PCR";
    updateMarket(indicators());
    drawChart();
    if (selectedInterval !== 5) refreshSelectedIndexOverviewCandles(selectedIndex);
    if (exchangeOpen && liveIndexInstrumentKey && liveIndexInstrumentOwner === selectedIndex) {
      connectUpstoxWebSocket();
    }
  } catch (error) {
    if (!isLiveMode || indexName !== selectedIndex || timeframeMinutes !== selectedInterval) return;
    liveConnected = false;
    $("liveConnectionState").textContent = "CANDLE FEED ERROR • " + selectedIndex;
    $("liveDataReceived").textContent = String(error?.message || error).slice(0, 110);
    $("liveLastUpdate").textContent = "--";
    $("indexCoverageStatus").textContent = selectedIndex + " • DATA UNAVAILABLE";
    if (selectedIndex === "NIFTY") $("coverageNiftyState").textContent = "NO LIVE CANDLE DATA";
    marketOverviewCandles = [];
    marketOverviewIndex = null;
    marketOverviewPreviousClose = null;
    $("dayHigh").textContent = "--";
    $("dayLow").textContent = "--";
    $("indexChange").textContent = "PREVIOUS CLOSE NOT AVAILABLE";
    $("dayChange").textContent = "--";
    const statusKnown = hasFreshUpstoxMarketStatus();
    const closed = statusKnown && upstoxMarketStatus.open === false;
    $("dataSourceStatus").textContent = closed ? "UPSTOX • MARKET CLOSED" :
      statusKnown ? "UPSTOX ANALYTICS • ERROR" : "UPSTOX • STATUS UNKNOWN";
    $("chartStatus").textContent = closed ? "HISTORICAL CANDLES ONLY" :
      statusKnown ? "LIVE DATA UNAVAILABLE" : "LIVE DATA PAUSED";
    if (!candles.length) {
      showNoLiveData();
      updateScenarioStatus();
    } else updateLiveAnalysis();
  } finally {
    liveRefreshInFlight = false;
    if (liveRefreshPending) {
      liveRefreshPending = false;
      queueMicrotask(() => refreshLiveCandles());
    }
  }
}

// WebSocket V3 supplies the live index LTP; historical candle polling is handled separately.
async function refreshLiveQuote() {
  if (!isLiveMode || liveQuoteInFlight) return;
  liveQuoteInFlight = true;
  try {
    const now = Date.now();
    if (!isIndianMarketSession(new Date(now))) {
      liveWsConnected = false;
      $("liveConnectionState").textContent = "MARKET CLOSED • HISTORICAL CANDLES ONLY";
      if (liveWs && liveWs.readyState === WebSocket.OPEN) {
        try { liveWs.close(1000, "Market session ended"); } catch (_) {}
      }
      return;
    }
    if (liveWsConnected && liveWs && liveWs.readyState === WebSocket.OPEN &&
        lastAnyIndexTickAt && now - lastAnyIndexTickAt <= 60000) {
      $("liveConnectionState").textContent = lastWsTickAt && now - lastWsTickAt <= 60000
        ? "CONNECTED • WEBSOCKET V3"
        : "MULTI-INDEX STREAM ACTIVE • WAITING FOR " + indexName + " TICK";
      return;
    }
    $("liveConnectionState").textContent = "WAITING FOR MULTI-INDEX WEBSOCKET TICK";
    if (!liveWs || (liveWs.readyState !== WebSocket.OPEN && liveWs.readyState !== WebSocket.CONNECTING)) {
      connectUpstoxWebSocket();
    }
  } catch (error) {
    $("liveConnectionState").textContent = "LIVE QUOTE CHECK ERROR";
  } finally {
    liveQuoteInFlight = false;
  }
}

async function refreshSelectedIndexFutureCandles() {
  if (!isLiveMode) return;
  if (futureCandleInFlight) {
    futureCandleRefreshPending = true;
    return;
  }
  const selectedIndex = indexName;
  if (timeframeMinutes !== 5) {
    futureFeedConnected = false;
    futureFeedError = "SELECT 5-MIN FOR FUTURES VWAP";
    setIndicatorText("futureFeedStatus", futureFeedError);
    updateMarket(indicators());
    return;
  }
  futureCandleInFlight = true;
  try {
    const response = await fetch(LIVE_API + "/api/index-futures-candles?index=" +
      encodeURIComponent(selectedIndex) + "&interval=5", liveRequestOptions(18000));
    const contentType = response.headers.get("content-type") || "unknown";
    const rawResponse = await response.text();
    if (!isLiveMode || indexName !== selectedIndex) return;
    let payload = {};
    try {
      payload = rawResponse ? JSON.parse(rawResponse) : {};
    } catch {
      const preview = rawResponse.trim().slice(0, 45).replace(/\\s+/g, " ");
      throw new Error("HTTP " + response.status + " • NON_JSON_" + contentType + (preview ? " • " + preview : ""));
    }
    const rows = payload?.data?.data?.candles ?? payload?.data?.candles;
    if (!response.ok) {
      const details = payload?.details;
      const detailText = typeof details === "string" ? details :
        details?.errors?.[0]?.message || details?.message || payload?.message || payload?.error || "API_REQUEST_FAILED";
      throw new Error("HTTP " + response.status + " • " + String(detailText).slice(0, 65));
    }
    if (payload?.ok !== true) {
      throw new Error("API_OK_FALSE • " + String(payload?.error || payload?.message || "response flag missing").slice(0, 55));
    }
    if (payload?.provider !== "UPSTOX" || payload?.index !== selectedIndex ||
        Number(payload?.interval) !== 5 || typeof payload?.instrumentKey !== "string" || !payload.instrumentKey) {
      throw new Error("FUTURES IDENTITY MISMATCH • " + selectedIndex);
    }
    if (!Array.isArray(rows)) {
      const rootKeys = Object.keys(payload || {}).slice(0, 7).join(",");
      const dataKeys = Object.keys(payload?.data || {}).slice(0, 7).join(",");
      throw new Error("CANDLE_SCHEMA_MISSING • root[" + rootKeys + "] data[" + dataKeys + "]");
    }
    const responseTime = Date.parse(payload.receivedAt || "");
    if (!Number.isFinite(responseTime) || Date.now() - responseTime > 120000 || responseTime - Date.now() > 30000) {
      throw new Error(selectedIndex + " futures response timestamp is missing or stale");
    }

    const parsed = rows.map(row => ({
      timestamp: row[0],
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]) || 0
    })).filter(row =>
      typeof row.timestamp === "string" &&
      Number.isFinite(Date.parse(row.timestamp)) &&
      [row.open, row.high, row.low, row.close].every(Number.isFinite) &&
      row.high >= Math.max(row.open, row.close) &&
      row.low <= Math.min(row.open, row.close) &&
      row.volume >= 0
    ).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

    const unique = [];
    const seen = new Set();
    for (const row of parsed) {
      const key = Date.parse(row.timestamp);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(row);
    }
    if (unique.length < 21 || !unique.some(row => row.volume > 0)) {
      throw new Error("Not enough valid Futures candles with traded volume");
    }
    if (isIndianMarketSession(new Date())) {
      const latestFutureTime = Date.parse(unique[unique.length - 1].timestamp);
      const futureAge = Date.now() - latestFutureTime;
      if (futureAge < -300000 || futureAge > 600000) {
        throw new Error("Latest " + selectedIndex + " futures candle is outside the 10-minute live freshness window");
      }
    }

    if (!isLiveMode || indexName !== selectedIndex) return;
    futureCandles = unique.slice(-500);
    futureIndex = selectedIndex;
    futureInstrumentKey = payload.instrumentKey || null;
    futureTradingSymbol = payload.tradingSymbol || null;
    futureReceivedAt = payload.receivedAt || new Date().toISOString();
    futureCandleTotalCount = Number(payload.candleCount) || rows.length;
    futureVolumeCandleCount = Number(payload.volumeCandleCount) || unique.filter(row => row.volume > 0).length;
    futureFeedConnected = true;
    futureFeedError = null;

    const metrics = futureVolumeMetrics();
    setIndicatorText("futureFeedStatus", metrics.vwap !== null ? "CONNECTED • VWAP READY" : "CONNECTED • CHECKING ALIGNMENT");
    updateMarket(indicators());
  } catch (error) {
    if (!isLiveMode || indexName !== selectedIndex) return;
    futureFeedConnected = false;
    futureFeedError = String(error?.message || error).slice(0, 90);
    setIndicatorText("futureFeedStatus", "ERROR • " + futureFeedError);
    updateMarket(indicators());
  } finally {
    futureCandleInFlight = false;
    if (futureCandleRefreshPending) {
      futureCandleRefreshPending = false;
      queueMicrotask(() => refreshSelectedIndexFutureCandles());
    }
  }
}

async function refreshHeavyweights() {
  if (!isLiveMode || indexName !== "NIFTY" || !isIndianMarketSession() || heavyweightInFlight) return;
  const selectedIndex = indexName;
  heavyweightInFlight = true;
  try {
    const response = await fetch(LIVE_API + "/api/index-breadth?index=NIFTY", liveRequestOptions(15000));
    const payload = await response.json().catch(() => ({}));
    if (!isLiveMode || indexName !== selectedIndex) return;
    const receivedAt = Date.parse(payload.receivedAt || "");
    const weightsAsOf = Date.parse(payload.weightAsOf || "");
    const constituents = Array.isArray(payload.constituents) ? payload.constituents : [];
    const allQuotes = Array.isArray(payload.quotes) ? payload.quotes : [];
    const totalWeight = constituents.reduce((sum, item) => sum + Number(item.weight || 0), 0);
    const readinessProblems = [];
    if (!response.ok) readinessProblems.push("HTTP_" + response.status);
    if (payload.ok !== true) readinessProblems.push("API_NOT_OK");
    if (payload.provider !== "UPSTOX") readinessProblems.push("PROVIDER_MISMATCH");
    if (payload.index !== "NIFTY") readinessProblems.push("INDEX_MISMATCH");
    if (payload.mode !== "WEIGHTED_CONSTITUENT") {
      readinessProblems.push("WEIGHTS_NOT_READY_" + String(payload.mode || "MODE_MISSING"));
    }
    if (payload.source !== "NSE_OFFICIAL_CONSTITUENT_FILE") readinessProblems.push("CONSTITUENT_SOURCE_MISMATCH");
    if (payload.weightSource !== "NSE_INDICES_MONTHLY_REPORT_WEIGHTAGE") {
      readinessProblems.push("WEIGHT_SOURCE_MISMATCH_" + String(payload.weightSource || "MISSING"));
    }
    if (!Number.isFinite(weightsAsOf)) readinessProblems.push("WEIGHT_ASOF_MISSING");
    else if (weightsAsOf > Date.now() + 86400000 || Date.now() - weightsAsOf > 45 * 86400000) {
      readinessProblems.push("WEIGHT_SNAPSHOT_STALE");
    }
    if (!Number.isFinite(receivedAt)) readinessProblems.push("QUOTE_SNAPSHOT_TIMESTAMP_MISSING");
    else if (Date.now() - receivedAt > 60000 || receivedAt - Date.now() > 30000) {
      readinessProblems.push("QUOTE_SNAPSHOT_STALE");
    }
    if (constituents.length !== 50) readinessProblems.push("CONSTITUENT_COUNT_" + constituents.length);
    if (allQuotes.length !== 50) readinessProblems.push("QUOTE_COUNT_" + allQuotes.length);
    if (Math.abs(totalWeight - 100) > 0.5) readinessProblems.push("WEIGHT_TOTAL_" + totalWeight.toFixed(2));
    if (readinessProblems.length) {
      const upstreamDetail = payload.details || payload.error;
      throw new Error(upstreamDetail
        ? String(upstreamDetail).slice(0, 180)
        : readinessProblems.join(" • ").slice(0, 180));
    }
    const top10 = allQuotes.slice().sort((a, b) => Number(b.weight) - Number(a.weight)).slice(0, 10);
    const quotes = top10.map(item => {
      const lastPrice = Number(item.lastPrice);
      const previousClose = Number(item.previousClose);
      return {
        symbol: String(item.symbol || ""),
        weight: Number(item.weight),
        lastPrice,
        previousClose,
        changePct: previousClose > 0 ? (lastPrice - previousClose) / previousClose * 100 : NaN
      };
    });
    if (quotes.length !== 10 || quotes.some(q => !q.symbol ||
        ![q.weight, q.lastPrice, q.previousClose, q.changePct].every(Number.isFinite) ||
        q.weight <= 0 || q.lastPrice <= 0 || q.previousClose <= 0 ||
        Math.abs(q.changePct) > 25)) {
      throw new Error("NIFTY top-10 heavyweight quote values failed validation");
    }
    if (!isLiveMode || indexName !== selectedIndex) return;
    if (!isIndianMarketSession()) {
      setIndicatorText("heavyweightStatus", "MARKET CLOSED • LAST SNAPSHOT NOT LIVE");
      updateLiveAnalysis();
      return;
    }
    const summary = MarketMath.heavyweightConfirmation(quotes);
    if (!summary.available) throw new Error(summary.reason || "Heavyweight confirmation unavailable");
    heavyweightSnapshot = { ...summary, available: true, receivedAt: payload.receivedAt, quotes };
    const status = summary.confirmedSide || "MIXED / NO CONFIRMATION";
    setIndicatorText("heavyweightStatus", status);
    setIndicatorText("heavyweightBreadth", summary.advancers + " UP • " + summary.decliners + " DOWN • " + summary.weightedChangePct.toFixed(3) + "% weighted • weights as of " + payload.weightAsOf);
    updateLiveAnalysis();
  } catch (error) {
    if (!isLiveMode || indexName !== selectedIndex) return;
    if (!isIndianMarketSession()) {
      const closed = hasFreshUpstoxMarketStatus() && upstoxMarketStatus.open === false;
      setIndicatorText("heavyweightStatus", closed
        ? "MARKET CLOSED • LAST SNAPSHOT NOT LIVE" : "UPSTOX STATUS UNKNOWN • PAUSED");
      updateLiveAnalysis();
      return;
    }
    heavyweightSnapshot = null;
    setIndicatorText("heavyweightStatus", "UNAVAILABLE");
    setIndicatorText("heavyweightBreadth", String(error?.message || error).slice(0, 100));
    updateLiveAnalysis();
  } finally {
    heavyweightInFlight = false;
  }
}

function optionChainNumber(value, decimals = 0) {
  if (value == null || value === "" || !Number.isFinite(Number(value))) return "--";
  return Number(value).toLocaleString("en-IN", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  });
}

function optionChainPrice(value) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? "₹" + optionChainNumber(amount, 2) : "--";
}

function optionChainSigned(value, decimals = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "--";
  return (number > 0 ? "+" : "") + optionChainNumber(number, decimals);
}

function optionChainChange(side) {
  const ltp = Number(side?.ltp);
  const close = Number(side?.closePrice);
  if (!Number.isFinite(ltp) || ltp <= 0 || !Number.isFinite(close) || close <= 0) return "--";
  const change = ltp - close;
  const percentage = change / close * 100;
  return (change > 0 ? "+" : "") + optionChainNumber(change, 2) +
    " (" + (percentage > 0 ? "+" : "") + optionChainNumber(percentage, 2) + "%)";
}

function optionChainOiChange(side) {
  const oi = Number(side?.oi);
  const previous = Number(side?.previousOi);
  return Number.isFinite(oi) && Number.isFinite(previous)
    ? optionChainSigned(oi - previous) : "--";
}

function optionChainGreeks(side) {
  const values = [
    ["Δ", side?.delta, 2],
    ["Θ", side?.theta, 2],
    ["Γ", side?.gamma, 4],
    ["V", side?.vega, 2]
  ];
  const label = values.map(([name, value, digits]) =>
    name + " " + (Number.isFinite(Number(value)) ? optionChainNumber(value, digits) : "--")
  ).join("  ");
  const pop = Number.isFinite(Number(side?.pop)) ? " • POP " + optionChainNumber(side.pop, 1) + "%" : "";
  return { text: values.map(([, value, digits]) =>
    Number.isFinite(Number(value)) ? optionChainNumber(value, digits) : "--"
  ).join(" / "), title: label + pop };
}

function appendOptionChainCell(row, value, className = "", title = "") {
  const cell = document.createElement("td");
  cell.textContent = value == null ? "--" : String(value);
  if (className) cell.className = className;
  if (title) cell.title = title;
  row.appendChild(cell);
  return cell;
}

function registerOptionChainLiveCell(instrumentKey, field, cell) {
  if (typeof instrumentKey !== "string" || !instrumentKey) return;
  const entry = optionChainLiveCells.get(instrumentKey) || {};
  entry[field] = cell;
  optionChainLiveCells.set(instrumentKey, entry);
}

function updateOptionChainLivePrice(instrumentKey, ltpc) {
  const side = optionChainLiveSides.get(instrumentKey);
  if (!isLiveMode || optionChainSnapshot?.index !== indexName || !side) return false;
  const ltp = Number(ltpc?.ltp);
  if (!Number.isFinite(ltp) || ltp <= 0) return false;
  const rawTimestamp = Number(ltpc?.ltt);
  const tickTime = Number.isFinite(rawTimestamp) && rawTimestamp > 0
    ? new Date(rawTimestamp) : new Date();
  const tickAge = Date.now() - tickTime.getTime();
  if (Number.isNaN(tickTime.getTime()) || tickAge > 30000 || tickAge < -30000) return false;

  side.ltp = ltp;
  const closePrice = Number(ltpc?.cp);
  if (Number.isFinite(closePrice) && closePrice > 0) side.closePrice = closePrice;
  const change = ltp - Number(side.closePrice);
  const changeClass = Number.isFinite(change) && Number(side.closePrice) > 0
    ? change > 0 ? "option-positive" : change < 0 ? "option-negative" : "" : "";
  const cells = optionChainLiveCells.get(instrumentKey);
  if (cells?.ltp) {
    cells.ltp.textContent = optionChainPrice(ltp);
    cells.ltp.classList.remove("option-positive", "option-negative");
    if (changeClass) cells.ltp.classList.add(changeClass);
  }
  if (cells?.change) {
    cells.change.textContent = optionChainChange(side);
    cells.change.classList.remove("option-positive", "option-negative");
    if (changeClass) cells.change.classList.add(changeClass);
  }
  const updated = $("optionChainUpdated");
  if (updated) updated.textContent = tickTime.toLocaleTimeString();
  return true;
}

function renderOptionChainRows(rows, spot) {
  const body = $("optionChainRows");
  if (!body) return;
  optionChainLiveCells = new Map();
  const optionChainScrollBox = body.closest(".option-chain-table-wrap");
  const optionChainScrollLeft = optionChainScrollBox?.scrollLeft || 0;
  const optionChainRowsFragment = document.createDocumentFragment();
  const sorted = [...rows].sort((a, b) => Number(a.strikePrice) - Number(b.strikePrice));
  if (!sorted.length) {
    const empty = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 23;
    cell.className = "option-chain-empty";
    cell.textContent = "NO STRIKE DATA FOR THIS EXPIRY";
    empty.appendChild(cell);
    optionChainRowsFragment.appendChild(empty);
    body.replaceChildren(optionChainRowsFragment);
    if (optionChainScrollBox) optionChainScrollBox.scrollLeft = optionChainScrollLeft;
    return;
  }

  let atmIndex = 0;
  for (let i = 1; i < sorted.length; i++) {
    if (Math.abs(Number(sorted[i].strikePrice) - spot) <
        Math.abs(Number(sorted[atmIndex].strikePrice) - spot)) atmIndex = i;
  }

  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i];
    const call = item.call || {};
    const put = item.put || {};
    const tr = document.createElement("tr");
    if (i === atmIndex) tr.classList.add("option-atm-row");

    const callGreeks = optionChainGreeks(call);
    const putGreeks = optionChainGreeks(put);
    const callChange = Number(call.ltp) - Number(call.closePrice);
    const putChange = Number(put.ltp) - Number(put.closePrice);
    const callChangeClass = Number.isFinite(callChange) && Number(call.ltp) > 0 && Number(call.closePrice) > 0
      ? callChange > 0 ? "option-positive" : callChange < 0 ? "option-negative" : "" : "";
    const putChangeClass = Number.isFinite(putChange) && Number(put.ltp) > 0 && Number(put.closePrice) > 0
      ? putChange > 0 ? "option-positive" : putChange < 0 ? "option-negative" : "" : "";
    const callOiChange = Number(call.oi) - Number(call.previousOi);
    const putOiChange = Number(put.oi) - Number(put.previousOi);
    const callOiClass = Number.isFinite(callOiChange) && callOiChange > 0 ? "option-positive" :
      Number.isFinite(callOiChange) && callOiChange < 0 ? "option-negative" : "";
    const putOiClass = Number.isFinite(putOiChange) && putOiChange > 0 ? "option-positive" :
      Number.isFinite(putOiChange) && putOiChange < 0 ? "option-negative" : "";

    const callCells = [
      [optionChainNumber(call.oi), ""],
      [optionChainOiChange(call), callOiClass],
      [optionChainNumber(call.volume), ""],
      [optionChainNumber(call.iv, 1), ""],
      [optionChainPrice(call.ltp), "option-ltp-cell " + callChangeClass],
      [optionChainChange(call), callChangeClass],
      [optionChainNumber(call.bidQty), ""],
      [optionChainPrice(call.bidPrice), ""],
      [optionChainPrice(call.askPrice), ""],
      [optionChainNumber(call.askQty), ""]
    ];
    for (let cellIndex = 0; cellIndex < callCells.length; cellIndex++) {
      const [value, css] = callCells[cellIndex];
      const cell = appendOptionChainCell(tr, value, css);
      if (cellIndex === 4) registerOptionChainLiveCell(call.instrumentKey, "ltp", cell);
      if (cellIndex === 5) registerOptionChainLiveCell(call.instrumentKey, "change", cell);
    }
    appendOptionChainCell(tr, callGreeks.text, "option-greeks-cell", callGreeks.title);

    const strike = document.createElement("td");
    strike.className = "option-strike-cell";
    const strikeValue = document.createElement("strong");
    strikeValue.textContent = optionChainNumber(item.strikePrice);
    strike.appendChild(strikeValue);
    if (i === atmIndex) {
      const atm = document.createElement("span");
      atm.className = "option-atm-tag";
      atm.textContent = "ATM";
      strike.appendChild(atm);
    }
    const callOiForPcr = Number(call.oi);
    const putOiForPcr = Number(put.oi);
    const pcrLabel = document.createElement("small");
    pcrLabel.className = "option-strike-pcr";
    pcrLabel.textContent = Number.isFinite(callOiForPcr) && callOiForPcr > 0 &&
      Number.isFinite(putOiForPcr) && putOiForPcr >= 0
      ? "PCR " + (putOiForPcr / callOiForPcr).toFixed(2)
      : "PCR --";
    strike.appendChild(pcrLabel);
    tr.appendChild(strike);

    appendOptionChainCell(tr, putGreeks.text, "option-greeks-cell", putGreeks.title);
    const putCells = [
      [optionChainNumber(put.askQty), ""],
      [optionChainPrice(put.askPrice), ""],
      [optionChainPrice(put.bidPrice), ""],
      [optionChainNumber(put.bidQty), ""],
      [optionChainChange(put), putChangeClass],
      [optionChainPrice(put.ltp), "option-ltp-cell " + putChangeClass],
      [optionChainNumber(put.iv, 1), ""],
      [optionChainNumber(put.volume), ""],
      [optionChainOiChange(put), putOiClass],
      [optionChainNumber(put.oi), ""]
    ];
    for (let cellIndex = 0; cellIndex < putCells.length; cellIndex++) {
      const [value, css] = putCells[cellIndex];
      const cell = appendOptionChainCell(tr, value, css);
      if (cellIndex === 4) registerOptionChainLiveCell(put.instrumentKey, "change", cell);
      if (cellIndex === 5) registerOptionChainLiveCell(put.instrumentKey, "ltp", cell);
    }
    optionChainRowsFragment.appendChild(tr);
  }
  body.replaceChildren(optionChainRowsFragment);
  if (optionChainScrollBox) optionChainScrollBox.scrollLeft = optionChainScrollLeft;

  // Center the current ATM row in its actual scroll container after a verified
  // expiry render. scrollIntoView handles the modal/page scroll owner reliably.
  if (window.AITradeOptionChainAutoScrollPending === true) {
    window.requestAnimationFrame(() => {
      if (window.AITradeOptionChainAutoScrollPending !== true) return;
      const atmRow = document.querySelector("#optionChainRows .option-atm-row");
      if (!atmRow || !atmRow.isConnected) return;
      atmRow.scrollIntoView({ block: "center", inline: "nearest", behavior: "auto" });
      window.AITradeOptionChainAutoScrollPending = false;
    });
  }
}

function isOptionChainPanelVisible() {
  if (window.AITradeDashboardLayoutReady !== true) return false;
  const panel = $("optionChainPanel");
  if (!panel) return false;
  for (let node = panel; node; node = node.parentElement) {
    if (node.hidden) return false;
    if (String(node.tagName || "").toUpperCase() === "DETAILS" && !node.open) return false;
  }
  return true;
}

function renderOptionChainSnapshotIfVisible() {
  if (!isOptionChainPanelVisible()) return false;
  const snapshot = optionChainDisplaySnapshot;
  if (!snapshot || snapshot.index !== indexName || !Array.isArray(snapshot.rows)) {
    if (isLiveMode) refreshOptionChain();
    return false;
  }
  if (!Number.isFinite(Number(snapshot.spot)) || Number(snapshot.spot) <= 0) return false;
  renderOptionChainRows(snapshot.rows, Number(snapshot.spot));
  return true;
}

window.AITradeRenderOptionChain = renderOptionChainSnapshotIfVisible;

function setOptionChainView(view) {
  const table = $("optionChainTable");
  if (!table) return;
  const options = {
    ltp: {
      callSpan: 2, putSpan: 2,
      hint: "Live option prices and volume by strike",
      label: "Option chain LTP view"
    },
    oi: {
      callSpan: 2, putSpan: 2,
      hint: "Open interest and change in OI by strike",
      label: "Option chain open interest view"
    },
    greeks: {
      callSpan: 1, putSpan: 1,
      hint: "Delta, Theta, Gamma and Vega for CE and PE",
      label: "Option chain Greeks view"
    },
    full: {
      callSpan: 11, putSpan: 11,
      hint: "All available CE and PE option-chain fields",
      label: "Full option chain view"
    }
  };
  const selected = Object.prototype.hasOwnProperty.call(options, view) ? view : "ltp";
  const config = options[selected];
  table.dataset.view = selected;
  table.setAttribute("aria-label", config.label);
  const callGroup = table.querySelector('[data-option-group="ce"]');
  const putGroup = table.querySelector('[data-option-group="pe"]');
  if (callGroup) callGroup.colSpan = config.callSpan;
  if (putGroup) putGroup.colSpan = config.putSpan;
  const hint = $("optionChainViewHint");
  if (hint) hint.textContent = config.hint;
  document.querySelectorAll("[data-option-view]").forEach(button => {
    const active = button.dataset.optionView === selected;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  });
}

function updateOptionExpiryPicker(index, expiries, activeExpiry) {
  const picker = $("optionExpirySelect");
  if (!picker) return;
  const available = [...new Set((Array.isArray(expiries) ? expiries : [])
    .map(value => String(value || ""))
    .filter(value => /^\d{4}-\d{2}-\d{2}$/.test(value)))]
    .sort();
  if (optionChainExpiryIndex !== index) {
    optionChainSelectedExpiry = "";
    optionChainExpiryIndex = index;
  }
  const selected = available.includes(optionChainSelectedExpiry)
    ? optionChainSelectedExpiry
    : available.includes(activeExpiry) ? activeExpiry : available[0] || "";
  const oldValues = [...picker.options].map(option => option.value);
  if (oldValues.length !== available.length ||
      oldValues.some((value, i) => value !== available[i])) {
    picker.replaceChildren();
    for (const date of available) {
      const option = document.createElement("option");
      option.value = date;
      const parsed = new Date(date + "T12:00:00+05:30");
      const label = new Intl.DateTimeFormat("en-IN", {
        weekday: "short", day: "2-digit", month: "short", year: "numeric",
        timeZone: "Asia/Kolkata"
      }).format(parsed);
      option.textContent = label.toUpperCase();
      picker.appendChild(option);
    }
  }
  picker.disabled = available.length === 0;
  if (selected) picker.value = selected;
  optionChainSelectedExpiry = selected;
  return selected;
}

async function refreshOptionChain() {
  if (!isLiveMode) return;
  const selectedIndex = indexName;
  const requestedExpiry = optionChainSelectedExpiry || "current_week";
  const marketOpenAtStart = isIndianMarketSession();
  // A closed-market snapshot may be reused only for the exact expiry selected.
  // Never let the previous expiry short-circuit a newly selected expiry fetch.
  if (!marketOpenAtStart && optionChainDisplaySnapshot?.index === selectedIndex &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(requestedExpiry) ||
       optionChainDisplaySnapshot.expiry === requestedExpiry)) {
    const lastFetch = Date.parse(optionChainDisplaySnapshot.receivedAt || "");
    if (Number.isFinite(lastFetch) && Date.now() - lastFetch < 5 * 60 * 1000) {
      if (isOptionChainPanelVisible()) renderOptionChainRows(optionChainDisplaySnapshot.rows, optionChainDisplaySnapshot.spot);
      return;
    }
  }
  if (!marketOpenAtStart) {
    const closed = hasFreshUpstoxMarketStatus() && upstoxMarketStatus.open === false;
    $("optionChainStatus").textContent = closed
      ? "LOADING LAST AVAILABLE UPSTOX SNAPSHOT • NOT LIVE"
      : "MARKET STATUS UNKNOWN • CHECKING LAST SNAPSHOT";
    renderOptionBuyerCandidate(null, closed ? "WAIT • MARKET CLOSED" : "WAIT • STATUS UNKNOWN",
      "Showing the last available read-only option-chain snapshot; no live prices or signals are generated while the market is closed.");
  }
  if (optionChainInFlight) {
    optionChainRefreshPending = true;
    return;
  }

  optionChainInFlight = true;
  try {
    const fetchExpiry = async expiry => {
      try {
        const response = await fetch(LIVE_API + "/api/index-option-chain?index=" +
          encodeURIComponent(selectedIndex) + "&expiry=" + encodeURIComponent(expiry), liveRequestOptions(18000));
        const payload = await response.json().catch(() => ({}));
        const returnedExpiries = Array.isArray(payload.availableExpiries)
          ? payload.availableExpiries.filter(value => /^\d{4}-\d{2}-\d{2}$/.test(String(value))).sort()
          : [];
        if (!response.ok || !payload.ok || payload.provider !== "UPSTOX" ||
            payload.index !== selectedIndex || !Array.isArray(payload.data) || payload.data.length < 5) {
          return {
            requested: expiry, ready: false,
            availableExpiries: returnedExpiries,
            reason: payload.details?.message || payload.error || "Invalid " + selectedIndex + " " + expiry + " option-chain response"
          };
        }
        const resolvedExpiry = String(payload.expiry || payload.data[0]?.expiry || "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(resolvedExpiry) ||
            (/^\d{4}-\d{2}-\d{2}$/.test(expiry) && resolvedExpiry !== expiry)) {
          throw new Error(expiry + " option-chain expiry identity mismatch");
        }
        const receivedAtMs = Date.parse(payload.receivedAt || "");
        if (!Number.isFinite(receivedAtMs) || Date.now() - receivedAtMs > 120000 ||
            receivedAtMs - Date.now() > 30000) {
          throw new Error(expiry + " option-chain snapshot is stale");
        }
        const rows = payload.data.map(row => ({
          ...row,
          strikePrice: Number(row.strikePrice),
          underlyingSpotPrice: Number(row.underlyingSpotPrice),
          call: {
            ...row.call,
            oi: Number(row.call?.oi), previousOi: Number(row.call?.previousOi),
            closePrice: Number(row.call?.closePrice), ltp: Number(row.call?.ltp),
            volume: Number(row.call?.volume), bidPrice: Number(row.call?.bidPrice),
            bidQty: Number(row.call?.bidQty), askPrice: Number(row.call?.askPrice),
            askQty: Number(row.call?.askQty), iv: row.call?.iv == null ? NaN : Number(row.call.iv),
            delta: row.call?.delta == null ? NaN : Number(row.call.delta), theta: row.call?.theta == null ? NaN : Number(row.call.theta),
            gamma: row.call?.gamma == null ? NaN : Number(row.call.gamma), vega: row.call?.vega == null ? NaN : Number(row.call.vega),
            pop: row.call?.pop == null ? NaN : Number(row.call.pop)
          },
          put: {
            ...row.put,
            oi: Number(row.put?.oi), previousOi: Number(row.put?.previousOi),
            closePrice: Number(row.put?.closePrice), ltp: Number(row.put?.ltp),
            volume: Number(row.put?.volume), bidPrice: Number(row.put?.bidPrice),
            bidQty: Number(row.put?.bidQty), askPrice: Number(row.put?.askPrice),
            askQty: Number(row.put?.askQty), iv: row.put?.iv == null ? NaN : Number(row.put.iv),
            delta: row.put?.delta == null ? NaN : Number(row.put.delta), theta: row.put?.theta == null ? NaN : Number(row.put.theta),
            gamma: row.put?.gamma == null ? NaN : Number(row.put.gamma), vega: row.put?.vega == null ? NaN : Number(row.put.vega),
            pop: row.put?.pop == null ? NaN : Number(row.put.pop)
          }
        }));
        if (rows.some(row =>
          !Number.isFinite(row.strikePrice) || row.strikePrice <= 0 ||
          !Number.isFinite(row.underlyingSpotPrice) || row.underlyingSpotPrice <= 0 ||
          ![row.call.oi, row.call.previousOi, row.call.closePrice, row.call.ltp, row.call.volume,
            row.call.bidPrice, row.call.bidQty, row.call.askPrice, row.call.askQty,
            row.put.oi, row.put.previousOi, row.put.closePrice, row.put.ltp, row.put.volume,
            row.put.bidPrice, row.put.bidQty, row.put.askPrice, row.put.askQty]
            .every(value => Number.isFinite(value) && value >= 0)
        )) throw new Error(expiry + " option-chain contains invalid market values");
        const spot = rows[0].underlyingSpotPrice;
        if (rows.some(row => Math.abs(row.underlyingSpotPrice - spot) / spot > 0.001)) {
          throw new Error(expiry + " option-chain has inconsistent underlying spot values");
        }
        const nearestDistance = Math.min(...rows.map(row => Math.abs(row.strikePrice - spot) / spot * 100));
        if (nearestDistance > 1.25) {
          throw new Error(expiry + " option-chain strikes do not cover current " + selectedIndex + " spot");
        }
        const availableExpiries = [...new Set([
          ...returnedExpiries, resolvedExpiry,
          ...rows.map(row => String(row.expiry || "")).filter(value => /^\d{4}-\d{2}-\d{2}$/.test(value))
        ])].sort();
        return { requested: expiry, payload, rows, spot, ready: true, partial: payload.partial === true || payload.upstreamChainStatus === "partial_success", expiry: resolvedExpiry, availableExpiries };
      } catch (error) {
        return { requested: expiry, ready: false, reason: String(error?.message || error).slice(0, 120) };
      }
    };

    let primary = await fetchExpiry(requestedExpiry);
    if (!isLiveMode || indexName !== selectedIndex) return;
    if (optionChainSelectedExpiry && optionChainSelectedExpiry !== requestedExpiry) return;
    if (!primary.ready && /^\d{4}-\d{2}-\d{2}$/.test(requestedExpiry) &&
        Array.isArray(primary.availableExpiries) &&
        !primary.availableExpiries.includes(requestedExpiry)) {
      optionChainSelectedExpiry = "";
      primary = await fetchExpiry("current_week");
    }
    if (!primary.ready) throw new Error(primary.reason || "No verified live option expiry is available for " + selectedIndex);

    const primaryExpiry = primary.expiry;
    const expiryOptions = primary.availableExpiries;
    const nextExpiry = expiryOptions.find(value => value > primaryExpiry) ||
      [...expiryOptions].filter(value => value < primaryExpiry).pop() || "";
    const available = [primary];
    if (nextExpiry) {
      const comparison = await fetchExpiry(nextExpiry);
      if (comparison.ready && comparison.expiry !== primaryExpiry) available.push(comparison);
    }

    if (!isLiveMode || indexName !== selectedIndex ||
        (optionChainSelectedExpiry && optionChainSelectedExpiry !== requestedExpiry &&
         optionChainSelectedExpiry !== primaryExpiry)) return;

    const rows = primary.rows;
    const spot = primary.spot;
    if (available.some(item => Math.abs(item.spot - spot) / spot > 0.001)) {
      throw new Error("Available expiry spot references do not match");
    }
    optionChainSelectedExpiry = primaryExpiry;
    updateOptionExpiryPicker(selectedIndex, expiryOptions, primaryExpiry);

    const contractRows = available.flatMap(item => item.rows);
    const callOi = rows.reduce((sum, row) => sum + row.call.oi, 0);
    const putOi = rows.reduce((sum, row) => sum + row.put.oi, 0);
    const pcr = callOi > 0 ? putOi / callOi : null;
    const near = [...rows]
      .sort((a, b) => Math.abs(a.strikePrice - spot) - Math.abs(b.strikePrice - spot))
      .slice(0, 11);
    const nearCallDelta = near.reduce((sum, row) => sum + (row.call.oi - row.call.previousOi), 0);
    const nearPutDelta = near.reduce((sum, row) => sum + (row.put.oi - row.put.previousOi), 0);
    const comparedExpiries = available.map(item => item.expiry);
    const partialData = available.some(item => item.partial === true);
    const expiryCoverageReady = comparedExpiries.length >= 2 && !partialData;

    const nextSnapshot = {
      index: selectedIndex, pcr, callDelta: nearCallDelta, putDelta: nearPutDelta, spot,
      receivedAt: primary.payload.receivedAt, expiry: primaryExpiry, rows, contractRows,
      comparedExpiries, expiryCoverageReady, partialData,
      primaryPartial: primary.partial === true, availableExpiries: expiryOptions
    };
    optionChainDisplaySnapshot = nextSnapshot;
    try {
      localStorage.setItem("ai-trade-by-darshan-option-chain-v1:" + selectedIndex,
        JSON.stringify({ savedAt: Date.now(), snapshot: nextSnapshot }));
    } catch (_) {}

    if (!isIndianMarketSession()) {
      optionChainSnapshot = null;
      optionChainLiveSides.clear();
      optionChainLiveCells.clear();
      const closed = hasFreshUpstoxMarketStatus() && upstoxMarketStatus.open === false;
      $("optionChainStatus").textContent = closed
        ? "MARKET CLOSED • LAST UPSTOX SNAPSHOT • NOT LIVE"
        : "MARKET STATUS UNKNOWN • LAST UPSTOX SNAPSHOT • NOT LIVE";
      $("optionChainPcr").textContent = Number.isFinite(pcr) ? pcr.toFixed(2) : "--";
      $("optionChainCallOi").textContent = callOi.toLocaleString("en-IN");
      $("optionChainPutOi").textContent = putOi.toLocaleString("en-IN");
      const maxCallClosed = [...rows].sort((a, b) => b.call.oi - a.call.oi)[0];
      const maxPutClosed = [...rows].sort((a, b) => b.put.oi - a.put.oi)[0];
      $("optionChainResistance").textContent = maxCallClosed ? String(maxCallClosed.strikePrice) : "--";
      $("optionChainSupport").textContent = maxPutClosed ? String(maxPutClosed.strikePrice) : "--";
      if ($("optionChainSpot")) $("optionChainSpot").textContent = optionChainNumber(spot, 2);
      if ($("optionChainSpotStatus")) {
        $("optionChainSpotStatus").textContent = "LAST UPSTOX SNAPSHOT • NOT A LIVE TICK";
        $("optionChainSpotStatus").className = "option-chain-spot-status is-waiting";
      }
      if ($("optionChainStrikeCount")) $("optionChainStrikeCount").textContent = String(rows.length);
      $("optionChainUpdated").textContent = "Fetched " + new Date(primary.payload.receivedAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
      if (window.AITradeOptionChainAutoScrollExpiry === primaryExpiry) {
        window.AITradeOptionChainAutoScrollPending = true;
        window.AITradeOptionChainAutoScrollExpiry = "";
      }
      if (isOptionChainPanelVisible()) renderOptionChainRows(rows, spot);
      const optionHeadingClosed = $("optionChainPanel")?.querySelector("h2");
      if (optionHeadingClosed) optionHeadingClosed.textContent = selectedIndex + " OPTION CHAIN • " + primaryExpiry;
      renderOptionBuyerCandidate(null, "WAIT • MARKET CLOSED",
        "Snapshot is for display only. Live signal validation resumes only after a verified market-open status.");
      return;
    }

    // Partial Upstox responses may be displayed, but they are never accepted
    // as OI/contract evidence for a signal or paper-entry decision.
    optionChainSnapshot = partialData ? null : nextSnapshot;
    if (window.AITradeOptionChainAutoScrollExpiry === primaryExpiry) {
      window.AITradeOptionChainAutoScrollPending = true;
      window.AITradeOptionChainAutoScrollExpiry = "";
    }
    optionChainLiveSides = new Map();
    if (partialData) {
      optionChainLiveCells.clear();
    } else {
      for (const contract of contractRows) {
        if (contract.call?.instrumentKey) optionChainLiveSides.set(contract.call.instrumentKey, contract.call);
        if (contract.put?.instrumentKey) optionChainLiveSides.set(contract.put.instrumentKey, contract.put);
      }
      subscribeOptionChainFeeds();
    }
    $("optionChainStatus").textContent = primary.partial
      ? "LIVE • PARTIAL CHAIN • " + primaryExpiry
      : available.some(item => item.partial)
        ? "LIVE • " + primaryExpiry + " • EXPIRY COMPARISON PARTIAL"
        : expiryCoverageReady
          ? "LIVE • " + primaryExpiry + " • NEXT EXPIRY VERIFIED"
          : "LIVE • " + primaryExpiry + " • SINGLE EXPIRY";
    $("optionChainPcr").textContent = Number.isFinite(pcr) ? pcr.toFixed(2) : "--";
    $("optionChainCallOi").textContent = callOi.toLocaleString("en-IN");
    $("optionChainPutOi").textContent = putOi.toLocaleString("en-IN");
    const maxCall = [...rows].sort((a, b) => b.call.oi - a.call.oi)[0];
    const maxPut = [...rows].sort((a, b) => b.put.oi - a.put.oi)[0];
    $("optionChainResistance").textContent = maxCall ? String(maxCall.strikePrice) : "--";
    $("optionChainSupport").textContent = maxPut ? String(maxPut.strikePrice) : "--";
    const optionSpotTickFresh = lastWsTickAt > 0 && Date.now() - lastWsTickAt <= 60000;
    if ($("optionChainSpot") && !optionSpotTickFresh) {
      $("optionChainSpot").textContent = optionChainNumber(spot, 2);
    }
    if ($("optionChainSpotStatus") && !optionSpotTickFresh) {
      $("optionChainSpotStatus").textContent = "CHAIN SNAPSHOT • NOT A LIVE TICK";
      $("optionChainSpotStatus").className = "option-chain-spot-status is-waiting";
    }
    if ($("optionChainStrikeCount")) $("optionChainStrikeCount").textContent = String(rows.length);
    // Fetch and validate the chain in the background for OI/signal logic, but
    // defer thousands of table DOM nodes until the user opens an index detail.
    if (isOptionChainPanelVisible()) renderOptionChainRows(rows, spot);

    const optionHeading = $("optionChainPanel")?.querySelector("h2");
    if (optionHeading) optionHeading.textContent = selectedIndex + " OPTION CHAIN • " + primaryExpiry;
    $("optionChainUpdated").textContent = new Date(primary.payload.receivedAt).toLocaleTimeString();
    if (!expiryCoverageReady) {
      renderOptionBuyerCandidate(null, "WAIT • EXPIRY COMPARISON INCOMPLETE",
        "One selected expiry is visible, but a second distinct expiry is not available for signal validation.");
    }
    if (selectedIndex === "NIFTY" && timeframeMinutes === 5) {
      updateLiveAnalysis();
    } else {
      renderOptionBuyerCandidate(null, "WAIT • " + selectedIndex + " SIGNAL ENGINE NOT ENABLED",
        "The selected expiry's full chain is displayed. Automated paper entries remain limited to the validated NIFTY 5-minute engine.");
      updateScenarioStatus();
    }
  } catch (error) {
    if (!isLiveMode || indexName !== selectedIndex) return;
    if (!isIndianMarketSession()) {
      const cacheKey = "ai-trade-by-darshan-option-chain-v1:" + selectedIndex;
      let cached = null;
      try {
        const stored = JSON.parse(localStorage.getItem(cacheKey) || "null");
        const savedAt = Number(stored?.savedAt);
        const candidate = stored?.snapshot;
        const today = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
        }).format(new Date());
        if (candidate?.index === selectedIndex &&
            /^\d{4}-\d{2}-\d{2}$/.test(String(candidate.expiry || "")) &&
            candidate.expiry >= today &&
            (!/^\d{4}-\d{2}-\d{2}$/.test(requestedExpiry) || candidate.expiry === requestedExpiry) &&
            Number.isFinite(savedAt) && Date.now() - savedAt <= 7 * 86400000 &&
            Array.isArray(candidate.rows) && candidate.rows.length >= 5 &&
            Number.isFinite(Number(candidate.spot)) && Number(candidate.spot) > 0) {
          cached = candidate;
        }
      } catch (_) {}
      if (cached) {
        optionChainDisplaySnapshot = cached;
        optionChainSnapshot = null;
        optionChainLiveSides.clear();
        optionChainLiveCells.clear();
        const cachedRows = cached.rows;
        const cachedCallOi = cachedRows.reduce((sum, row) => sum + Number(row.call?.oi || 0), 0);
        const cachedPutOi = cachedRows.reduce((sum, row) => sum + Number(row.put?.oi || 0), 0);
        $("optionChainStatus").textContent = "CACHED LAST SNAPSHOT • NOT LIVE • " + cached.expiry;
        $("optionChainPcr").textContent = cachedCallOi > 0 ? (cachedPutOi / cachedCallOi).toFixed(2) : "--";
        $("optionChainCallOi").textContent = cachedCallOi.toLocaleString("en-IN");
        $("optionChainPutOi").textContent = cachedPutOi.toLocaleString("en-IN");
        const maxCallCached = [...cachedRows].sort((a, b) => Number(b.call?.oi || 0) - Number(a.call?.oi || 0))[0];
        const maxPutCached = [...cachedRows].sort((a, b) => Number(b.put?.oi || 0) - Number(a.put?.oi || 0))[0];
        $("optionChainResistance").textContent = maxCallCached ? String(maxCallCached.strikePrice) : "--";
        $("optionChainSupport").textContent = maxPutCached ? String(maxPutCached.strikePrice) : "--";
        if ($("optionChainSpot")) $("optionChainSpot").textContent = optionChainNumber(cached.spot, 2);
        if ($("optionChainSpotStatus")) {
          $("optionChainSpotStatus").textContent = "CACHED SNAPSHOT • NOT A LIVE TICK";
          $("optionChainSpotStatus").className = "option-chain-spot-status is-waiting";
        }
        if ($("optionChainStrikeCount")) $("optionChainStrikeCount").textContent = String(cachedRows.length);
        $("optionChainUpdated").textContent = "Captured " + new Date(cached.receivedAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
        updateOptionExpiryPicker(selectedIndex, cached.availableExpiries || [cached.expiry], cached.expiry);
        if (isOptionChainPanelVisible()) renderOptionChainRows(cachedRows, cached.spot);
        renderOptionBuyerCandidate(null, "WAIT • MARKET CLOSED",
          "Showing a previously captured snapshot. It is not live and is not used for signal validation.");
      } else {
        const closed = hasFreshUpstoxMarketStatus() && upstoxMarketStatus.open === false;
        $("optionChainStatus").textContent = closed
          ? "MARKET CLOSED • NO SAVED OPTION SNAPSHOT"
          : "MARKET STATUS UNKNOWN • OPTION SNAPSHOT UNAVAILABLE";
        const body = $("optionChainRows");
        if (body) {
          body.replaceChildren();
          const row = document.createElement("tr");
          const cell = document.createElement("td");
          cell.colSpan = 23;
          cell.className = "option-chain-empty";
          cell.textContent = "NO VERIFIED UPSTOX OPTION-CHAIN SNAPSHOT IS AVAILABLE FOR " + selectedIndex;
          row.appendChild(cell);
          body.appendChild(row);
        }
      }
      return;
    }
    optionChainSnapshot = null;
    optionChainDisplaySnapshot = null;
    optionChainLiveSides.clear();
    optionChainLiveCells.clear();
    const optionError = String(error?.message || error).replace(/[^A-Z0-9 _.-]/gi, " ").slice(0, 54);
    $("optionChainStatus").textContent = "UNAVAILABLE • " + (optionError || "UPSTREAM DATA NOT READY");
    ["optionChainPcr", "optionChainCallOi", "optionChainPutOi", "optionChainResistance",
      "optionChainSupport", "optionChainUpdated", "optionChainSpot", "optionChainStrikeCount"]
      .forEach(id => setIndicatorText(id, "--"));
    const body = $("optionChainRows");
    if (body) {
      body.replaceChildren();
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 23;
      cell.className = "option-chain-empty";
      cell.textContent = "OPTION CHAIN DATA NOT AVAILABLE • " + (optionError || "WAITING FOR UPSTOX");
      row.appendChild(cell);
      body.appendChild(row);
    }
    renderOptionBuyerCandidate(null, "WAIT • EXPIRY COMPARISON FAILED",
      String(error?.message || error).slice(0, 160));
    updateLiveAnalysis();
  } finally {
    optionChainInFlight = false;
    if (optionChainRefreshPending) {
      optionChainRefreshPending = false;
      queueMicrotask(() => refreshOptionChain());
    }
  }
}

document.querySelectorAll("[data-option-view]").forEach(button => {
  button.addEventListener("click", () => setOptionChainView(button.dataset.optionView));
});
setOptionChainView("ltp");

$("optionExpirySelect")?.addEventListener("change", event => {
  const selected = String(event.target?.value || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(selected)) return;
  optionChainSelectedExpiry = selected;
  optionChainExpiryIndex = indexName;
  // Wait for this exact expiry's verified response before re-centering;
  // an older in-flight refresh must not consume the one-shot scroll request.
  window.AITradeOptionChainAutoScrollExpiry = selected;
  window.AITradeOptionChainAutoScrollPending = false;
  $("optionChainStatus").textContent = "LOADING • EXPIRY " + selected;
  const body = $("optionChainRows");
  if (body) {
    body.replaceChildren();
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 23;
    cell.className = "option-chain-empty";
    cell.textContent = "LOADING " + selected + " OPTION CHAIN...";
    row.appendChild(cell);
    body.appendChild(row);
  }
  if (optionChainInFlight) optionChainRefreshPending = true;
  refreshOptionChain();
});

function switchToLive() {
  if (window.MultiIndexPaperTrading) window.MultiIndexPaperTrading.stop();
  if (window.MultiIndexScanner) window.MultiIndexScanner.stop();
  activePaperTrade = null;
  lastPaperEntryCandleTime = null;
  restorePaperState();
  if (activePaperTrade && window.MultiIndexPaperTrading) {
    const existingMultiIndexPosition = window.MultiIndexPaperTrading.getPosition("NIFTY");
    const migrated = Boolean(existingMultiIndexPosition) ||
      window.MultiIndexPaperTrading.importLegacy(activePaperTrade);
    if (migrated) {
      activePaperTrade = null;
      lastPaperEntryCandleTime = null;
      try { localStorage.removeItem(PAPER_STATE_KEY); } catch (_) {}
    }
  }
  if (activePaperTrade) {
    indexName = activePaperTrade.index || "NIFTY";
    timeframeMinutes = 5;
    $("indexSelect").value = indexName;
    $("timeframe").value = "5";
  }
  isLiveMode = true;
  // Preserve selected scope unless an open legacy paper position requires its NIFTY 5-minute monitoring feed.
  updateLiveScopeControls();
  stopDemoTimer();
  if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
  stopIntradayLivePolling();
  activeSide = null;
  chartLevels = null;
  markers = [];
  eventLog = [];
  liveConnected = false;
  lastLivePollAt = null;
  lastWsConnectionAt = 0;
  lastWsTickAt = 0;
  lastAnyIndexTickAt = 0;
  lastWsMessageAt = 0;
  candles = [];
  price = 0;
  startPrice = 0;
  marketOverviewCandles = [];
  marketOverviewIndex = null;
  marketOverviewPreviousClose = null;
  marketOverviewPendingIndex = null;
  $("liveConnectionState").textContent = "CONNECTING";
  $("liveDataReceived").textContent = "WAITING FOR LIVE MODE";
  $("liveLastUpdate").textContent = "--";
  $("indexCoverageStatus").textContent = "CONNECTING";
  $("coverageNiftyPrice").textContent = "--";
  $("coverageNiftyState").textContent = "Connecting to Upstox";
  clearSide("ce");
  clearSide("pe");
  $("headerMode").textContent = "🔒 LIVE DATA";
  $("modeStatus").textContent = "UPSTOX ANALYTICS • CONNECTING";
  $("modeStatus").className = "mode-status live";
  $("liveNotice").hidden = false;
  $("liveNotice").textContent = "Live Upstox data is read-only. A virtual paper position opens only after a fully validated BUY CE / BUY PE signal and a fresh executable option quote. No broker orders are sent.";
  $("demoModeBtn").classList.remove("active");
  $("liveModeBtn").classList.add("active");
  const tests = document.querySelector(".test-panel");
  if (tests) tests.hidden = true;
  $("dataSourceStatus").textContent = "UPSTOX ANALYTICS • CONNECTING";
  $("chartStatus").textContent = "CONNECTING";
  $("liveConnectionState").textContent = "CHECKING UPSTOX MARKET STATUS";
  upstoxMarketStatus = null; upstoxMarketExchange = marketExchangeForIndex(); upstoxMarketCheckedAt = 0;
  officialIndexCloseSnapshot = null;
  officialIndexCloseRefreshAt = 0;
  // Start the six-index historical overview batch while exchange status is checked.
  window.MultiIndexScanner?.warmOverview?.();
  // Fetch the official daily close independently of scanner readiness and the
  // selected exchange-status request. The endpoint returns NSE and BSE closes
  // together for all six dashboard indices.
  refreshOfficialIndexCloses(true);
  if (officialIndexCloseTimer) clearInterval(officialIndexCloseTimer);
  officialIndexCloseTimer = setInterval(() => refreshOfficialIndexCloses(), 30000);
  refreshUpstoxMarketStatus();
  window.MultiIndexPaperTrading?.start?.({ allowNewEntries: true });
  if (upstoxMarketStatusTimer) clearInterval(upstoxMarketStatusTimer);
  upstoxMarketStatusTimer = setInterval(refreshUpstoxMarketStatus, 60000);
  futureCandles = [];
  futureFeedConnected = false;
  futureFeedError = null;
  futureInstrumentKey = null;
  futureTradingSymbol = null;
  futureReceivedAt = null;
  futureCandleTotalCount = 0;
  futureVolumeCandleCount = 0;
  startAllIndexCoverageFeeds();
  refreshLiveCandles();
  // A one-time historical candle request loads the chart. Recurring candle and
  // intraday polling start only after Upstox verifies NORMAL_OPEN.
}

/* TIMEFRAME */

function changeTimeframe(value) {
  const nextTimeframe = Number(value);
  if (isLiveMode && activePaperTrade && nextTimeframe !== 5) {
    $("timeframe").value = "5";
    $("mainEvent").textContent = "PAPER POSITION ACTIVE";
    $("mainMessage").textContent = "KEEP 5-MIN DATA FOR PAPER EXIT MONITORING";
    $("mainDetail").textContent = "The open paper position requires completed NIFTY 5-minute candles and the exact option bid quote for exit checks. Timeframe switching is paused until it closes.";
    return;
  }
  timeframeMinutes = nextTimeframe;

  if (!timeframeLabels[timeframeMinutes]) timeframeMinutes = 5;

  if (isLiveMode) {
    candles = [];
    liveConnected = false;
    liveAnalysisResult = null;
    $("liveDataReceived").textContent = "WAITING FOR " + getTimeframeLabel() + " CANDLES";
    $("chartStatus").textContent = "CONNECTING";
    $("mainEvent").textContent = "LIVE ANALYSIS • WAIT";
    $("mainMessage").textContent = "NO ENTRY • " + getTimeframeLabel().toUpperCase() + " DATA LOADING";
    $("mainDetail").textContent = "Previous timeframe signals and option candidates were cleared. Waiting for this timeframe's official candles and matching confirmations.";
    renderOptionBuyerCandidate(null,
      indexName === "NIFTY" && timeframeMinutes === 5 ? "WAIT • REFRESHING 5-MIN DATA" : "WAIT • SIGNAL ENGINE NIFTY 5-MIN ONLY",
      "No option candidate is carried over from another index or timeframe.");
    setDashboardStatus("UPSTOX ANALYTICS", "CONNECTING • " + indexName + " " + timeframeMinutes + "M",
      "WAIT • DATA LOADING", "#ffb52e");
    refreshLiveCandles();
    refreshSelectedIndexFutureCandles();
    refreshOptionChain();
    return;
  }

  activeSide = null;
  chartLevels = null;
  markers = [];
  eventLog = [];
  tickCount = 0;

  resetConfirmation();
  initChart();

  clearSide("ce");
  clearSide("pe");

  updateMarket(indicators());
  refresh();
  drawChart();

  event(
    "DEMO TIMEFRAME CHANGED",
    "#159bff",
    "Timeframe " + getTimeframeLabel()
  );
}

/* INDEX CHANGE */

function changeIndex(value) {
  const nextIndex = String(value || "").toUpperCase();
  const allowedIndexes = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"];
  if (!allowedIndexes.includes(nextIndex)) {
    syncSelectedIndexUI();
    return;
  }
  if (isLiveMode && activePaperTrade && nextIndex !== (activePaperTrade.index || "NIFTY")) {
    syncSelectedIndexUI();
    $("mainEvent").textContent = "PAPER POSITION ACTIVE";
    $("mainMessage").textContent = "CLOSE THE NIFTY PAPER POSITION BEFORE CHANGING INDEX";
    $("mainDetail").textContent = "The open paper position is monitored from its own NIFTY 5-minute candles and option bid quotes. Switching index is paused so it cannot be monitored using another index's data.";
    return;
  }

  indexName = nextIndex;
  syncSelectedIndexUI();
  if (isLiveMode) {
    // Keep the shared six-index WebSocket and its watchdog alive while the
    // selected chart changes. Only the selected chart's own tick freshness resets.
    stopIntradayLivePolling();
    if (liveWs && liveWs.readyState === WebSocket.OPEN) {
      liveWsIndex = nextIndex;
      liveWsInstrumentKey = coverageInstrumentKeys[nextIndex] || null;
      subscribeAvailableIndexFeeds(liveWs);
    }

    liveIndexInstrumentKey = null;
    liveIndexInstrumentOwner = null;
    lastWsTickAt = 0;
    upstoxMarketStatus = null;
    upstoxMarketExchange = marketExchangeForIndex();
    upstoxMarketCheckedAt = 0;

    candles = [];
    price = 0;
    startPrice = 0;
    liveConnected = false;
    liveAnalysisResult = null;
    marketOverviewCandles = [];
    marketOverviewIndex = null;
    marketOverviewPreviousClose = null;
    marketOverviewPendingIndex = null;
    optionChainSnapshot = null;
    optionChainLiveSides.clear();
    optionChainLiveCells.clear();
    optionChainSelectedExpiry = "";
    optionChainExpiryIndex = indexName;
    const expiryPicker = $("optionExpirySelect");
    if (expiryPicker) {
      expiryPicker.replaceChildren();
      const waitingOption = document.createElement("option");
      waitingOption.value = "";
      waitingOption.textContent = "WAITING FOR LIVE EXPIRIES";
      expiryPicker.appendChild(waitingOption);
      expiryPicker.disabled = true;
    }
    heavyweightSnapshot = null;
    futureCandles = [];
    futureIndex = null;
    futureCandleRefreshPending = false;
    futureInstrumentKey = null;
    futureTradingSymbol = null;
    futureReceivedAt = null;
    futureCandleTotalCount = 0;
    futureVolumeCandleCount = 0;
    futureFeedConnected = false;
    futureFeedError = "WAITING FOR " + indexName + " FUTURES";

    $("liveConnectionState").textContent = "CONNECTING • " + indexName;
    $("mainEvent").textContent = "LIVE ANALYSIS • WAIT";
    $("mainMessage").textContent = "NO ENTRY • " + indexName + " DATA LOADING";
    $("mainDetail").textContent = "Previous index signals and option candidates were cleared. Waiting for this index's own official candles, futures and option-chain data.";
    renderOptionBuyerCandidate(null, "WAIT • " + indexName + " DATA LOADING",
      "Candidate details are cleared until the selected index's own option-chain contracts are verified.");
    setDashboardStatus("UPSTOX ANALYTICS", "CONNECTING • " + indexName,
      "WAIT • DATA LOADING", "#ffb52e");
    $("liveDataReceived").textContent = "WAITING FOR " + indexName + " CANDLES";
    $("chartStatus").textContent = "CONNECTING";
    $("indexName").textContent = indexName;
    $("indexPrice").textContent = "--";
    $("indexChange").textContent = "WAITING FOR " + indexName + " DATA";
    $("trendValue").textContent = "WAIT";
    $("lastUpdate").textContent = "--";
    $("chartOhlc").textContent = "O: --   H: --   L: --   C: --";
    $("optionChainStatus").textContent = "WAITING FOR " + indexName + " OPTION CHAIN";
    if ($("optionChainSpotStatus")) {
      $("optionChainSpotStatus").textContent = "WAITING FOR LIVE INDEX TICK";
      $("optionChainSpotStatus").className = "option-chain-spot-status is-waiting";
    }
    const optionHeading = $("optionChainPanel")?.querySelector("h2");
    if (optionHeading) optionHeading.textContent = indexName + " OPTION CHAIN • FULL STRIKE LADDER";
    ["optionChainPcr", "optionChainCallOi", "optionChainPutOi", "optionChainResistance",
      "optionChainSupport", "optionChainUpdated", "optionChainSpot", "optionChainStrikeCount"]
      .forEach(id => setIndicatorText(id, "--"));
    const chainRows = $("optionChainRows");
    if (chainRows) {
      chainRows.replaceChildren();
      const waitingRow = document.createElement("tr");
      const waitingCell = document.createElement("td");
      waitingCell.colSpan = 23;
      waitingCell.className = "option-chain-empty";
      waitingCell.textContent = "WAITING FOR " + indexName + " OPTION CHAIN";
      waitingRow.appendChild(waitingCell);
      chainRows.appendChild(waitingRow);
    }
    updateIndicatorPanel({});
    setIndicatorText("futureFeedStatus", futureFeedError);
    setIndicatorText("futureFeedInstrument", "--");
    setIndicatorText("futureFeedLastUpdate", "--");
    setIndicatorText("futureFeedCandles", "--");

    refreshLiveCandles();
    refreshUpstoxMarketStatus();
    // Fetch this index chain immediately instead of waiting for the 60-second poll.
    refreshOptionChain();
    drawChart();
    return;
  }

  activeSide = null;
  chartLevels = null;
  markers = [];
  eventLog = [];
  tickCount = 0;

  resetConfirmation();
  initChart();

  clearSide("ce");
  clearSide("pe");

  updateMarket(indicators());
  refresh();
  drawChart();

  event("DEMO INDEX CHANGED", "#159bff", "Index " + indexName);
}

/* BUTTONS */

$("demoModeBtn")?.addEventListener("click", switchToDemo);
$("liveModeBtn")?.addEventListener("click", switchToLive);

$("testCE")?.addEventListener("click", () => {
  if (!isLiveMode && !activeSide) startSide("BULLISH", indicators());
});

$("testPE")?.addEventListener("click", () => {
  if (!isLiveMode && !activeSide) startSide("BEARISH", indicators());
});

$("testEarly")?.addEventListener("click", () => {
  if (!isLiveMode) closeSide("DEMO SCENARIO ENDED EARLY");
});

$("testTarget")?.addEventListener("click", () => {
  if (!isLiveMode) closeSide("DEMO UPPER MARKER REACHED");
});

$("testSL")?.addEventListener("click", () => {
  if (!isLiveMode) closeSide("DEMO LOWER MARKER REACHED");
});

$("resetDemo")?.addEventListener("click", resetDemo);
$("signalView")?.addEventListener("change", refresh);

$("indexSelect")?.addEventListener("change", e => changeIndex(e.target.value));

const indexBoard = $("indexBoard");
indexBoard?.addEventListener("click", event => {
  const card = event.target.closest("[data-chart-index]");
  if (!card || !indexBoard.contains(card)) return;
  changeIndex(card.dataset.chartIndex);
});
indexBoard?.addEventListener("keydown", event => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const card = event.target.closest("[data-chart-index]");
  if (!card || !indexBoard.contains(card)) return;
  event.preventDefault();
  changeIndex(card.dataset.chartIndex);
});

$("timeframe")?.addEventListener("change", e => changeTimeframe(e.target.value));

$("settingsBtn")?.addEventListener("click", () => {
  if (isLiveMode) return;

  paused = !paused;

  $("monitorStatus").textContent = paused ? "Paused" : "Demo monitoring";
  $("settingsBtn").textContent = paused ? "▶" : "⚙";

  updateScenarioStatus();

  event(
    paused ? "Demo simulator paused" : "Demo simulator resumed",
    "#159bff",
    "Synthetic simulator status changed."
  );
});

$("notifyBtn")?.addEventListener("click", async () => {
  if (!("Notification" in window)) {
    updateAlertControl();
    return;
  }

  if (Notification.permission === "denied") {
    updateAlertControl();
    return;
  }

  if (Notification.permission === "granted") {
    alertsEnabled = !alertsEnabled;
  } else {
    const permission = await Notification.requestPermission();
    alertsEnabled = permission === "granted";
  }

  try { localStorage.setItem(ALERTS_STORAGE_KEY, alertsEnabled ? "true" : "false"); }
  catch (_) {}

  updateAlertControl();

  if (alertsEnabled) {
    sendMarketNotification("AI TRADE ALERTS ON • APP ONLY",
      "Browser alerts work while this dashboard is running. App-closed push alerts are not configured. No broker orders.",
      "ai-trade-alerts-enabled");
  }
});

let liveTabResumeInFlight = false;
let lastLiveTabResumeAt = 0;

// Browsers may suspend timers and WebSocket callbacks while a tab is hidden.
// Resume only after re-verifying Upstox status, and explicitly retire a stale
// OPEN socket before requesting a replacement. An OPEN readyState alone does
// not prove that the stream is still delivering market ticks.
async function resumeLiveFeedsAfterTabReturn(source = "tab-return") {
  if (!isLiveMode || liveTabResumeInFlight) return;
  const now = Date.now();
  if (now - lastLiveTabResumeAt < 1500) return;
  liveTabResumeInFlight = true;
  lastLiveTabResumeAt = now;
  try {
    const socket = liveWs;
    // Only a fresh decoded index LTPC tick proves the shared stream is alive.
    // Control/heartbeat messages must not mask a stalled price feed after tab resume.
    const activityAt = lastAnyIndexTickAt || lastWsConnectionAt;
    const socketState = socket ? socket.readyState : WebSocket.CLOSED;
    const staleSocket = socket && (
      socketState === WebSocket.CLOSED ||
      socketState === WebSocket.CLOSING ||
      (activityAt > 0 && now - activityAt > 20000) ||
      (socketState === WebSocket.CONNECTING && liveWsConnectStartedAt > 0 &&
        now - liveWsConnectStartedAt > 20000)
    );

    if (staleSocket) {
      // Detach first so the old socket's delayed onclose callback cannot
      // schedule a second reconnect while this recovery is already running.
      liveWs = null;
      liveWsConnected = false;
      liveWsInstrumentKey = null;
      liveWsIndex = null;
      if (wsWatchdogTimer) {
        clearInterval(wsWatchdogTimer);
        wsWatchdogTimer = null;
      }
      if (liveWsReconnectTimer) {
        clearTimeout(liveWsReconnectTimer);
        liveWsReconnectTimer = null;
      }
      if (liveWsHandshakeTimer) {
        clearTimeout(liveWsHandshakeTimer);
        liveWsHandshakeTimer = null;
      }
      liveWsConnectStartedAt = 0;
      try { socket.close(4000, "BACKGROUND_TAB_RESUME"); } catch (_) {}
      $("liveConnectionState").textContent = "TAB RESUMED • RECONNECTING LIVE FEED";
    } else {
      $("liveConnectionState").textContent = "TAB RESUMED • CHECKING LIVE FEED";
    }

    // Do not gate on the old market-status timestamp. It can expire while the
    // tab is hidden; refresh it first, then decide whether the market is open.
    await refreshUpstoxMarketStatus();
    if (!isLiveMode) return;
    if (!hasFreshUpstoxMarketStatus()) {
      $("liveConnectionState").textContent = "MARKET STATUS CHECK • RETRYING";
      setTimeout(() => {
        if (isLiveMode && document.visibilityState === "visible") {
          resumeLiveFeedsAfterTabReturn("status-retry");
        }
      }, 2500);
      return;
    }
    if (upstoxMarketStatus.open !== true) return;

    // Refresh the six overview quotes and selected chart after the fresh
    // status check. refreshLiveCandles reconnects the shared WebSocket once
    // its selected instrument key is validated.
    await Promise.all([
      refreshAllIndexLiveQuotes(),
      refreshLiveCandles()
    ]);
    if (!isLiveMode || !isIndianMarketSession()) return;
    if (!liveWs || (liveWs.readyState !== WebSocket.OPEN &&
        liveWs.readyState !== WebSocket.CONNECTING)) {
      connectUpstoxWebSocket();
    }
    startIntradayLivePolling();
  } catch (error) {
    $("liveConnectionState").textContent = "TAB RESUME RECOVERY • RETRYING";
    $("mainDetail").textContent = "Live feed recovery after tab return failed: " +
      String(error?.message || error).slice(0, 140);
    setTimeout(() => {
      if (isLiveMode && document.visibilityState === "visible") {
        resumeLiveFeedsAfterTabReturn("recovery-retry");
      }
    }, 3000);
  } finally {
    liveTabResumeInFlight = false;
  }
}

document.addEventListener("visibilitychange", () => {
  updateAlertControl();
  if (document.visibilityState === "visible") {
    resumeLiveFeedsAfterTabReturn("visibilitychange");
    refreshOfficialIndexCloses(true);
  }
});

// Focus and pageshow are backup resume signals for browsers where tab visibility
// events are delayed or the page returns from the back-forward cache.
window.addEventListener("focus", () => {
  resumeLiveFeedsAfterTabReturn("window-focus");
});
window.addEventListener("pageshow", event => {
  if (event.persisted) resumeLiveFeedsAfterTabReturn("pageshow");
});

// Chrome may freeze background pages and later emit the Page Lifecycle
// "resume" event. Recover feeds directly instead of waiting for a click.
document.addEventListener("resume", () => {
  resumeLiveFeedsAfterTabReturn("lifecycle-resume");
});

// A restored network connection should also recover the shared market stream.
window.addEventListener("online", () => {
  if (document.visibilityState === "visible") {
    resumeLiveFeedsAfterTabReturn("network-online");
  }
});


/* CANDLE COUNTDOWN — updates every second */
function updateCandleCountdown() {
  const el = $("candleCountdown");
  if (!el) return;

  if (isLiveMode) {
    // Re-evaluate the shared quote freshness every second so a quiet/stale feed
    // cannot leave the selected chart showing an old live price.
    renderIndexPriceHeader();
    // Keep the visible Overview cards on the same freshness transition.
    window.dispatchEvent(new Event("ai-trade-index-quotes-updated"));
    const now = new Date();
    if (!hasFreshUpstoxMarketStatus()) {
      el.textContent = "STATUS UNKNOWN";
      return;
    }
    if (upstoxMarketStatus.open !== true) {
      el.textContent = "MARKET CLOSED";
      return;
    }
    const parts = indiaTimeParts(now);
    const sessionEnd = Date.UTC(parts.year, parts.month - 1, parts.day, 15, 30) - 330 * 60 * 1000;
    const bucket = currentSelectedCandleBucket(now, timeframeMinutes);
    const boundary = Math.min(bucket.getTime() + timeframeMinutes * 60000, sessionEnd);
    const remaining = Math.max(0, Math.ceil((boundary - now.getTime()) / 1000));
    const mm = String(Math.floor(remaining / 60)).padStart(2, "0");
    const ss = String(remaining % 60).padStart(2, "0");
    el.textContent = mm + ":" + ss + " • LIVE " + timeframeMinutes + "M";
    return;
  }
  if (paused) {
    el.textContent = "PAUSED";
    return;
  }

  const durationMs = timeframeMinutes * 60 * 1000;
  const elapsed = currentCandleStartedAt ? Date.now() - currentCandleStartedAt : 0;
  const remaining = Math.max(0, durationMs - elapsed);
  const totalSeconds = Math.ceil(remaining / 1000);
  const mm = String(Math.floor(totalSeconds / 60)).padStart(2, "0");
  const ss = String(totalSeconds % 60).padStart(2, "0");
  el.textContent = mm + ":" + ss;
}

/* CHART FULL SCREEN */
(function setupChartFullscreen() {
  const panel = document.querySelector(".chart-panel");
  const button = $("chartFullscreenBtn");
  if (!panel || !button) return;

  function setFullscreen(active) {
    panel.classList.toggle("chart-fullscreen", active);
    document.body.classList.toggle("chart-fullscreen-open", active);
    button.textContent = active ? "✕ EXIT FULL SCREEN" : "⛶ FULL SCREEN";
    requestAnimationFrame(() => {
      drawChart();
      window.dispatchEvent(new Event("resize"));
    });
  }

  button.addEventListener("click", () => {
    setFullscreen(!panel.classList.contains("chart-fullscreen"));
  });

  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && panel.classList.contains("chart-fullscreen")) {
      setFullscreen(false);
    }
  });
})();

/* START APP */

window.addEventListener("resize", drawChart);
window.setInterval(updateCandleCountdown, 1000);
updateCandleCountdown();

if ($("timeframe")) {
  timeframeMinutes = Number($("timeframe").value) || 5;
}

if (!timeframeLabels[timeframeMinutes]) timeframeMinutes = 5;

if ($("indexSelect")) {
  indexName = $("indexSelect").value || "NIFTY";
}
syncSelectedIndexUI();

initChart();
clearSide("ce");
clearSide("pe");
setMarketSymbols("SIDEWAYS");
updateMarket(indicators());
drawChart();
refresh();
updateAlertControl();
// Open in read-only LIVE mode by default. DEMO is an explicit manual choice.
switchToLive();
