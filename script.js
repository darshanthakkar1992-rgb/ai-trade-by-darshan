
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
let markers = [];
let activeSide = null;
let chartLevels = null;

let alertsEnabled = false;
let paused = false;
let eventLog = [];

let tickCount = 0;
let lastSignalBar = -1;
let lastSignalState = null;

// Fresh confirmation control
let waitingForFreshConfirmation = false;
let neutralSeenAfterClose = false;

let isLiveMode = false;
let tickTimer = null;

let timeframeMinutes = 5;

const timeframeLabels = {
  1: "1 Min",
  3: "3 Min",
  5: "5 Min",
  10: "10 Min",
  15: "15 Min",
  30: "30 Min",
  60: "1 Hour",
  1440: "1 Day"
};

function getTimeframeLabel() {
  return timeframeLabels[timeframeMinutes] || "5 Min";
}

/* ---------------- DEMO CANDLES ---------------- */

function makeCandle(p, drift = 0) {
  const o = p;

  const c =
    o +
    (Math.random() - 0.5) * o * 0.00065 +
    drift;

  const h = Math.max(o, c) + Math.random() * o * 0.00018;
  const l = Math.min(o, c) - Math.random() * o * 0.00018;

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

  let p = bases[indexName];

  for (let i = 0; i < 110; i++) {
    const c = makeCandle(p);

    candles.push(c);
    p = c.close;
  }

  price = p;
  startPrice = candles[0].open;
}

function addCandle() {
  const phase = Math.floor(tickCount / 45) % 2;

  const drift =
    (phase === 0 ? 1 : -1) *
    price * 0.00034;

  const c = makeCandle(price, drift);

  candles.push(c);

  if (candles.length > 110) {
    candles.shift();

    markers.forEach(m => {
      m.index = Math.max(0, m.index - 1);
    });
  }

  price = c.close;

  return c;
}

/* ---------------- INDICATORS ---------------- */

function ema(a, n) {
  if (a.length < n) return null;

  const k = 2 / (n + 1);

  let v =
    a.slice(0, n).reduce((x, y) => x + y, 0) / n;

  for (let i = n; i < a.length; i++) {
    v = a[i] * k + v * (1 - k);
  }

  return v;
}

function rsi(a, n = 14) {
  if (a.length <= n) return null;

  let g = 0;
  let l = 0;

  for (let i = a.length - n; i < a.length; i++) {
    const d = a[i] - a[i - 1];

    if (d > 0) g += d;
    else l -= d;
  }

  return l === 0
    ? 100
    : 100 - 100 / (1 + (g / n) / (l / n));
}

function macd(a) {
  const f = ema(a, 12);
  const s = ema(a, 26);

  if (f === null || s === null) return null;

  const line = f - s;
  const series = [];

  for (let i = 25; i < a.length; i++) {
    series.push(
      ema(a.slice(0, i + 1), 12) -
      ema(a.slice(0, i + 1), 26)
    );
  }

  const sig = ema(series, 9);

  return {
    line,
    signal: sig,
    hist: sig === null ? 0 : line - sig
  };
}

function adx() {
  if (candles.length < 28) return null;

  const dx = [];

  for (let end = 14; end < candles.length; end++) {
    let plus = 0;
    let minus = 0;
    let tr = 0;

    const a = candles.slice(end - 14, end + 1);

    for (let i = 1; i < a.length; i++) {
      const up = a[i].high - a[i - 1].high;
      const down = a[i - 1].low - a[i].low;

      plus += up > down && up > 0 ? up : 0;
      minus += down > up && down > 0 ? down : 0;

      tr += Math.max(
        a[i].high - a[i].low,
        Math.abs(a[i].high - a[i - 1].close),
        Math.abs(a[i].low - a[i - 1].close)
      );
    }

    const pdi = tr ? 100 * plus / tr : 0;
    const mdi = tr ? 100 * minus / tr : 0;

    dx.push(
      100 * Math.abs(pdi - mdi) /
      Math.max(pdi + mdi, 0.0001)
    );
  }

  const recent = dx.slice(-14);

  return recent.reduce((a, b) => a + b, 0) /
    recent.length;
}

function indicators() {
  const c = candles.map(x => x.close);
  const v = candles.map(x => x.volume);

  const vol =
    v.slice(-20).reduce((a, b) => a + b, 0) /
    Math.min(20, v.length);

  const typ = candles.reduce(
    (s, x) =>
      s + (x.high + x.low + x.close) / 3 * x.volume,
    0
  );

  const sumv = v.reduce((a, b) => a + b, 0);

  return {
    e9: ema(c, 9),
    e20: ema(c, 20),
    e50: ema(c, 50),
    rsi: rsi(c),
    macd: macd(c),
    adx: adx(),
    vwap: typ / sumv,
    volumeOK: v[v.length - 1] > vol
  };
}

/* ---------------- DEMO SIGNAL ---------------- */

function signalFor(x) {
  if (!x.macd || x.rsi === null || x.adx === null) {
    return null;
  }

  const ce =
    x.e9 > x.e20 &&
    x.e20 > x.e50 &&
    price > x.vwap &&
    x.rsi > 55 &&
    x.macd.hist > 0 &&
    x.adx >= 18 &&
    x.volumeOK;

  const pe =
    x.e9 < x.e20 &&
    x.e20 < x.e50 &&
    price < x.vwap &&
    x.rsi < 45 &&
    x.macd.hist < 0 &&
    x.adx >= 18 &&
    x.volumeOK;

  return ce && !pe ? "CE" :
         pe && !ce ? "PE" : null;
}

/* ---------------- HISTORY ---------------- */

function view() {
  return $("signalView")?.value || "BOTH";
}

function filtered() {
  return view() === "BOTH"
    ? eventLog
    : eventLog.filter(x => x.type === view());
}

function renderHistory() {
  const root = $("eventHistory");

  if (!root) return;

  const items = filtered();

  root.innerHTML = "";

  if (!items.length) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "No matching demo events yet.";
    root.appendChild(p);
    return;
  }

  items.slice(0, 12).forEach(x => {
    const d = document.createElement("div");

    d.className = "history-item";
    d.style.borderLeftColor = x.color;

    const t = document.createElement("time");
    t.textContent = x.time;

    const s = document.createElement("span");
    s.textContent = x.message;

    const detail = document.createElement("small");
    detail.textContent = x.detail;

    d.append(t, s, detail);
    root.appendChild(d);
  });
}

function renderMain() {
  const a = filtered();

  if (!a.length) {
    $("mainEvent").textContent = "◉ DEMO MONITORING";
    $("mainMessage").textContent = "No confirmed demo signal";
    $("mainDetail").textContent =
      "Calculating indicators from synthetic candles.";
    return;
  }

  const x = a[0];

  $("mainEvent").textContent = "● " + x.message;
  $("mainMessage").textContent = x.message;
  $("mainDetail").textContent = x.detail;
}

function refresh() {
  renderHistory();
  renderMain();
}

function event(msg, color, detail) {
  if (isLiveMode) return;

  const type =
    /\bCE\b/.test(msg) ? "CE" :
    /\bPE\b/.test(msg) ? "PE" : "GENERAL";

  eventLog.unshift({
    message: msg,
    color,
    detail: detail || "Synthetic educational demo event",
    type,
    time: new Date().toLocaleTimeString()
  });

  if (eventLog.length > 50) {
    eventLog.pop();
  }

  refresh();

  if (
    alertsEnabled &&
    "Notification" in window &&
    Notification.permission === "granted"
  ) {
    new Notification("AI TRADE — DEMO", {
      body: msg
    });
  }
}

/* ---------------- SIGNAL CARDS ---------------- */

function sideUI(s) {
  const p = s.type === "CE" ? "ce" : "pe";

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

  if (markers.length > 40) {
    markers.shift();
  }

  drawChart();
}

function startSide(type, ind) {
  if (isLiveMode || activeSide) return;

  const d = Math.max(price * 0.0012, 10);
  const entry = price;

  activeSide = {
    type,
    entry,
    target: type === "CE" ? entry + d : entry - d,
    sl: type === "CE" ? entry - d * 0.65 : entry + d * 0.65,
    status: "MONITORING",
    adverse: 0
  };

  chartLevels = {
    type,
    entry: activeSide.entry,
    target: activeSide.target,
    sl: activeSide.sl,
    exit: null,
    result: "ACTIVE"
  };

  sideUI(activeSide);

  const color = type === "CE" ? "#19e65c" : "#ff3949";

  marker("BUY " + type, color);

  event(
    "DEMO BUY " + type + " CONFIRMED",
    color,
    "Entry " + money(entry) +
    " | Target " + money(activeSide.target) +
    " | SL " + money(activeSide.sl) +
    " | Timeframe " + getTimeframeLabel() +
    " | EMA 9/20/50 " +
    money(ind.e9) + "/" +
    money(ind.e20) + "/" +
    money(ind.e50) +
    " | RSI " + ind.rsi.toFixed(1) +
    " | ADX " + ind.adx.toFixed(1)
  );

  drawChart();
}

function closeSide(reason) {
  if (isLiveMode) return;

  if (!activeSide) {
    event(
      "No active demo scenario",
      "#ffd323",
      "No simulated position is open."
    );
    return;
  }

  const s = activeSide;

  s.status = reason;
  sideUI(s);

  const color =
    reason === "TARGET ACHIEVED" ? "#19e65c" :
    reason === "STOP LOSS" ? "#ff3949" :
    "#ff9635";

  if (chartLevels) {
    chartLevels.exit = price;
    chartLevels.result = reason;
  }

  marker(
    reason === "TARGET ACHIEVED" ? "TARGET HIT" :
    reason === "STOP LOSS" ? "SL HIT" :
    "EARLY EXIT",
    color
  );

  event(
    s.type + " DEMO — " + reason,
    color,
    "Entry " + money(s.entry) +
    " | Target " + money(s.target) +
    " | SL " + money(s.sl) +
    " | Exit " + money(price) +
    " | Timeframe " + getTimeframeLabel()
  );

  activeSide = null;

  // Require a fresh confirmation after every exit
  waitingForFreshConfirmation = true;
  neutralSeenAfterClose = false;

  drawChart();
}

function checkExit(c, x) {
  if (!activeSide || isLiveMode) return;

  const s = activeSide;

  if (s.type === "CE") {
    if (c.low <= s.sl) {
      return closeSide("STOP LOSS");
    }

    if (c.high >= s.target) {
      return closeSide("TARGET ACHIEVED");
    }

    if (c.close < c.open && x.macd && x.macd.hist < 0) {
      s.adverse++;
    } else {
      s.adverse = 0;
    }

  } else {
    if (c.high >= s.sl) {
      return closeSide("STOP LOSS");
    }

    if (c.low <= s.target) {
      return closeSide("TARGET ACHIEVED");
    }

    if (c.close > c.open && x.macd && x.macd.hist > 0) {
      s.adverse++;
    } else {
      s.adverse = 0;
    }
  }

  if (s.adverse >= 3) {
    closeSide("EARLY EXIT");
  }
}

/* ---------------- MARKET DISPLAY ---------------- */

function updateMarket(x) {
  $("indexName").textContent = indexName;
  $("indexPrice").textContent = money(price);

  const ch = price - startPrice;
  const pct = ch / startPrice * 100;

  $("indexChange").textContent =
    (ch >= 0 ? "▲ +" : "▼ ") +
    money(ch) + " (" + pct.toFixed(2) + "%)";

  $("indexChange").style.color =
    ch >= 0 ? "#19e65c" : "#ff3949";

  const prev =
    candles[Math.max(0, candles.length - 12)].close;

  const trend =
    price > prev ? "BULLISH" :
    price < prev ? "BEARISH" :
    "SIDEWAYS";

  $("trendValue").textContent = trend;

  $("trendValue").style.color =
    trend === "BULLISH" ? "#19e65c" :
    trend === "BEARISH" ? "#ff3949" :
    "#ffd323";

  $("dayHigh").textContent =
    money(Math.max(...candles.map(c => c.high)));

  $("dayLow").textContent =
    money(Math.min(...candles.map(c => c.low)));

  $("dayChange").textContent =
    (ch >= 0 ? "+" : "") +
    money(ch) + " (" + pct.toFixed(2) + "%)";

  $("lastUpdate").textContent =
    new Date().toLocaleTimeString();

  $("monitorStatus").textContent =
    paused ? "Paused" : "Monitoring...";
}

/* ---------------- LIVE MODE DISPLAY ---------------- */

function showNoLiveData() {
  $("indexPrice").textContent = "--";
  $("indexChange").textContent = "NO LIVE DATA";
  $("trendValue").textContent = "NO LIVE DATA";
  $("lastUpdate").textContent = "--";

  $("dayHigh").textContent = "--";
  $("dayLow").textContent = "--";
  $("dayChange").textContent = "--";

  $("monitorStatus").textContent = "LIVE: NO DATA";

  $("mainEvent").textContent = "🔒 LIVE NOT CONNECTED";
  $("mainMessage").textContent = "No live market data";

  $("mainDetail").textContent =
    "Demo simulator paused. No live data provider is connected.";

  disableSide("ce");
  disableSide("pe");

  drawChart();
}

/* ---------------- CHART ---------------- */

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

function drawChart() {
  const canvas = $("chart");

  if (!canvas) return;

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

  if (isLiveMode) {
    ctx.fillStyle = "#a9c0da";
    ctx.font = "bold 15px Arial";
    ctx.textAlign = "center";

    ctx.fillText(
      "LIVE DATA NOT CONNECTED",
      w / 2,
      h / 2 - 8
    );

    ctx.font = "12px Arial";

    ctx.fillText(
      "Synthetic demo chart is paused",
      w / 2,
      h / 2 + 16
    );

    ctx.textAlign = "left";
    return;
  }

  const L = 8;
  const R = 58;
  const T = 12;
  const B = 29;

  const cw = w - L - R;
  const ch = h - T - B;

  const vals = candles.flatMap(c => [c.high, c.low]);

  if (chartLevels) {
    vals.push(
      chartLevels.entry,
      chartLevels.target,
      chartLevels.sl
    );

    if (chartLevels.exit !== null) {
      vals.push(chartLevels.exit);
    }
  }

  markers.forEach(m => vals.push(m.price));

  const hi = Math.max(...vals);
  const lo = Math.min(...vals);

  const pad = Math.max(
    (hi - lo) * 0.08,
    price * 0.0005
  );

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
      Math.max(
        2,
        y(Math.min(c.open, c.close)) -
        y(Math.max(c.open, c.close))
      )
    );
  });

  if (chartLevels) {
    level(
      ctx, L, cw,
      y(chartLevels.entry),
      "#35a9ff",
      "ENTRY " + money(chartLevels.entry)
    );

    level(
      ctx, L, cw,
      y(chartLevels.target),
      "#19e65c",
      "TARGET " + money(chartLevels.target)
    );

    level(
      ctx, L, cw,
      y(chartLevels.sl),
      "#ff3949",
      "STOP LOSS " + money(chartLevels.sl)
    );

    if (chartLevels.exit !== null) {
      level(
        ctx, L, cw,
        y(chartLevels.exit),
        "#ff9635",
        "EXIT " + money(chartLevels.exit)
      );
    }

    ctx.fillStyle = "#dcecff";
    ctx.font = "bold 10px Arial";

    ctx.fillText(
      chartLevels.type + " • " + chartLevels.result,
      L + 5,
      T + 11
    );
  }

  markers.slice(-12).forEach(m => {
    const x =
      L +
      Math.max(0, Math.min(candles.length - 1, m.index)) * step +
      step / 2;

    const yy = y(m.price);

    ctx.fillStyle = m.color;

    ctx.beginPath();
    ctx.arc(x, yy, 5, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#fff";
    ctx.font = "bold 10px Arial";

    ctx.fillText(
      m.label,
      x + 7,
      Math.max(T + 12, yy - 8)
    );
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

  ctx.fillText(
    "SYNTHETIC DEMO • " + getTimeframeLabel(),
    L + 5,
    h - 7
  );
}

/* ---------------- RESET ---------------- */

function resetDemo() {
  if (isLiveMode) return;

  activeSide = null;
  chartLevels = null;
  markers = [];
  eventLog = [];

  lastSignalBar = -1;
  lastSignalState = null;

  waitingForFreshConfirmation = false;
  neutralSeenAfterClose = false;

  tickCount = 0;

  clearSide("ce");
  clearSide("pe");

  refresh();
  drawChart();

  event(
    "Dashboard reset",
    "#159bff",
    "Demo history and simulated position cleared."
  );
}

/* ---------------- DEMO TIMER ---------------- */

function tick() {
  if (isLiveMode || paused) return;

  const c = addCandle();
  tickCount++;

  const x = indicators();

  updateMarket(x);
  checkExit(c, x);

  const currentSignal = signalFor(x);

  if (waitingForFreshConfirmation) {

    // Wait until all signal conditions become false
    if (currentSignal === null) {
      neutralSeenAfterClose = true;
    }

    // Allow a new signal only after neutral state
    else if (neutralSeenAfterClose && !activeSide) {
      waitingForFreshConfirmation = false;
      neutralSeenAfterClose = false;

      lastSignalBar = tickCount;
      startSide(currentSignal, x);
    }

  } else {

    const newConfirmation =
      currentSignal !== null &&
      currentSignal !== lastSignalState;

    if (
      !activeSide &&
      newConfirmation &&
      lastSignalBar !== tickCount
    ) {
      lastSignalBar = tickCount;
      startSide(currentSignal, x);
    }
  }

  lastSignalState = currentSignal;

  drawChart();
}

function startDemoTimer() {
  if (!tickTimer) {
    tickTimer = setInterval(tick, 3000);
  }
}

function stopDemoTimer() {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

/* ---------------- MODE SWITCH ---------------- */

function switchToDemo() {
  isLiveMode = false;
  paused = false;

  activeSide = null;
  chartLevels = null;
  markers = [];

  tickCount = 0;
  lastSignalBar = -1;
  lastSignalState = null;

  waitingForFreshConfirmation = false;
  neutralSeenAfterClose = false;

  initChart();

  clearSide("ce");
  clearSide("pe");

  updateMarket(indicators());

  refresh();
  drawChart();

  startDemoTimer();
}

function switchToLive() {
  isLiveMode = true;

  stopDemoTimer();

  activeSide = null;
  chartLevels = null;
  markers = [];

  showNoLiveData();
}

/* ---------------- TIMEFRAME ---------------- */

function changeTimeframe(value) {
  timeframeMinutes = Number(value);

  if (!timeframeLabels[timeframeMinutes]) {
    timeframeMinutes = 5;
  }

  if (isLiveMode) {
    showNoLiveData();
    return;
  }

  activeSide = null;
  chartLevels = null;
  markers = [];
  eventLog = [];

  lastSignalBar = -1;
  lastSignalState = null;

  waitingForFreshConfirmation = false;
  neutralSeenAfterClose = false;

  tickCount = 0;

  initChart();

  clearSide("ce");
  clearSide("pe");

  updateMarket(indicators());

  refresh();
  drawChart();

  event(
    "DEMO TIMEFRAME CHANGED: " + getTimeframeLabel(),
    "#159bff",
    "New synthetic demo session initialized. " +
    "One simulated candle every 3 seconds. " +
    "Not real market candle timing."
  );
}

/* ---------------- BUTTONS ---------------- */

$("demoModeBtn").addEventListener("click", switchToDemo);
$("liveModeBtn").addEventListener("click", switchToLive);

$("testCE").addEventListener("click", () => {
  if (!isLiveMode) startSide("CE", indicators());
});

$("testPE").addEventListener("click", () => {
  if (!isLiveMode) startSide("PE", indicators());
});

$("testEarly").addEventListener("click", () => {
  if (!isLiveMode) closeSide("EARLY EXIT");
});

$("testTarget").addEventListener("click", () => {
  if (!isLiveMode) closeSide("TARGET ACHIEVED");
});

$("testSL").addEventListener("click", () => {
  if (!isLiveMode) closeSide("STOP LOSS");
});

$("resetDemo").addEventListener("click", resetDemo);

$("signalView")?.addEventListener("change", refresh);

$("indexSelect").addEventListener("change", e => {
  indexName = e.target.value;

  if (isLiveMode) {
    showNoLiveData();
    return;
  }

  activeSide = null;
  chartLevels = null;
  markers = [];
  eventLog = [];

  lastSignalBar = -1;
  lastSignalState = null;

  waitingForFreshConfirmation = false;
  neutralSeenAfterClose = false;

  tickCount = 0;

  initChart();

  clearSide("ce");
  clearSide("pe");

  updateMarket(indicators());

  refresh();
  drawChart();

  event(
    "DEMO INDEX CHANGED: " + indexName,
    "#159bff",
    "New synthetic demo session initialized."
  );
});

$("timeframe").addEventListener("change", e => {
  changeTimeframe(e.target.value);
});

$("settingsBtn").addEventListener("click", () => {
  if (isLiveMode) return;

  paused = !paused;

  $("monitorStatus").textContent =
    paused ? "Paused" : "Monitoring...";

  $("settingsBtn").textContent =
    paused ? "▶" : "⚙";

  event(
    paused ? "Demo simulator paused" : "Demo simulator resumed",
    "#159bff",
    "Synthetic simulator control."
  );
});

$("notifyBtn").addEventListener("click", async () => {
  if (isLiveMode) return;

  if (!("Notification" in window)) {
    $("alertState").textContent = "N/A";
    return;
  }

  if (Notification.permission === "granted") {
    alertsEnabled = !alertsEnabled;

  } else if (Notification.permission !== "denied") {
    alertsEnabled =
      (await Notification.requestPermission()) === "granted";
  }

  $("alertState").textContent =
    alertsEnabled ? "ON" : "OFF";

  event(
    alertsEnabled
      ? "Browser demo alerts enabled"
      : "Browser demo alerts disabled",
    "#159bff",
    "Browser notification setting."
  );
});

/* ---------------- START APP ---------------- */

window.addEventListener("resize", drawChart);

const timeframeSelect = $("timeframe");

if (timeframeSelect) {
  timeframeMinutes = Number(timeframeSelect.value) || 5;
}

initChart();

clearSide("ce");
clearSide("pe");

updateMarket(indicators());

drawChart();
refresh();

startDemoTimer();
