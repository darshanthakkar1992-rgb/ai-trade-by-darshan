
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

let indexName = "NIFTY";
let price = bases.NIFTY;
let startPrice = price;
let candles = [];
let markers = [];
let activeSide = null;
let chartLevels = null;
let alertsEnabled = false;
let lastEvent = "Waiting for demo test";
let paused = false;
let eventLog = [];

const money = n => Number(n).toLocaleString("en-IN", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

function getView() {
  return $("signalView")?.value || "BOTH";
}

function getEventType(message) {
  const text = message.toUpperCase();

  if (text.includes("CE")) return "CE";
  if (text.includes("PE")) return "PE";

  return "GENERAL";
}

function filteredEvents() {
  const view = getView();

  if (view === "BOTH") return eventLog;

  return eventLog.filter(item => item.type === view);
}

function renderHistory() {
  const history = $("eventHistory");
  const events = filteredEvents();

  history.innerHTML = "";

  if (!events.length) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = `No ${getView() === "BOTH" ? "demo" : getView()} events yet.`;
    history.appendChild(p);
    return;
  }

  events.slice(0, 8).forEach(item => {
    const div = document.createElement("div");
    div.className = "history-item";
    div.style.borderLeftColor = item.color;

    const time = document.createElement("time");
    time.textContent = item.time;

    const span = document.createElement("span");
    span.textContent = item.message;

    div.append(time, span);
    history.appendChild(div);
  });
}

function renderMainEvent() {
  const events = filteredEvents();

  if (!events.length) {
    $("mainEvent").textContent = "◉ DEMO MONITORING";
    $("mainMessage").textContent = "Waiting for a demo test";
    $("mainDetail").textContent = "No matching demo event";
    return;
  }

  const latest = events[0];

  $("mainEvent").textContent = "● " + latest.message;
  $("mainMessage").textContent = latest.message;
  $("mainDetail").textContent = latest.detail;
}

function refreshEventDisplay() {
  renderHistory();
  renderMainEvent();
}

function makeCandle(previous) {
  const open = previous;
  const close = open + (Math.random() - 0.47) * (open * 0.0015);
  const high = Math.max(open, close) + Math.random() * open * 0.0005;
  const low = Math.min(open, close) - Math.random() * open * 0.0005;

  return { open, close, high, low };
}

function initChart() {
  candles = [];
  let p = price * 0.994;

  for (let i = 0; i < 55; i++) {
    const c = makeCandle(p);
    candles.push(c);
    p = c.close;
  }

  price = p;
  startPrice = candles[0].open;
}

function addCandle() {
  const c = makeCandle(price);

  candles.push(c);

  if (candles.length > 55) {
    candles.shift();

    // Keep old event markers aligned as chart scrolls
    markers.forEach(marker => {
      marker.index = Math.max(0, marker.index - 1);
    });
  }

  price = c.close;
}

function updateMarket() {
  $("indexName").textContent = indexName;
  $("indexPrice").textContent = money(price);

  const change = price - startPrice;
  const percent = startPrice ? (change / startPrice) * 100 : 0;

  $("indexChange").textContent =
    `${change >= 0 ? "▲ +" : "▼ "}${money(change)} (${percent.toFixed(2)}%)`;

  $("indexChange").style.color =
    change >= 0 ? "#19e65c" : "#ff3949";

  const first =
    candles[Math.max(0, candles.length - 12)]?.close || price;

  const trend = price >= first ? "BULLISH" : "BEARISH";

  $("trendValue").textContent = trend;
  $("trendValue").style.color =
    trend === "BULLISH" ? "#19e65c" : "#ff3949";

  $("dayHigh").textContent =
    money(Math.max(...candles.map(c => c.high)));

  $("dayLow").textContent =
    money(Math.min(...candles.map(c => c.low)));

  $("dayChange").textContent =
    `${change >= 0 ? "+" : ""}${money(change)} (${percent.toFixed(2)}%)`;

  $("lastUpdate").textContent =
    new Date().toLocaleTimeString();
}

// Add a visible event marker to the chart
function addChartMarker(label, color, markerPrice = price) {
  markers.push({
    index: candles.length - 1,
    price: markerPrice,
    color,
    label
  });

  if (markers.length > 20) {
    markers.shift();
  }

  drawChart();
}

// Draw a labelled event marker
function drawEventMarker(ctx, marker, x, y, chartTop, chartBottom) {
  const label = marker.label;
  const padding = 7;
  const height = 22;

  ctx.save();

  ctx.font = "bold 10px Arial";

  const textWidth = ctx.measureText(label).width;
  const boxWidth = textWidth + padding * 2;

  let boxX = x + 9;
  let boxY = y - height - 5;

  // Keep marker label inside chart area
  if (boxX + boxWidth > ctx.canvas.clientWidth - 5) {
    boxX = x - boxWidth - 9;
  }

  boxY = Math.max(
    chartTop + 2,
    Math.min(chartBottom - height - 2, boxY)
  );

  ctx.fillStyle = marker.color;
  ctx.globalAlpha = 0.95;

  ctx.beginPath();
  ctx.roundRect(boxX, boxY, boxWidth, height, 5);
  ctx.fill();

  ctx.globalAlpha = 1;
  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";

  ctx.fillText(label, boxX + padding, boxY + height / 2);

  // Marker dot
  ctx.fillStyle = marker.color;
  ctx.beginPath();
  ctx.arc(x, y, 5, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 1.2;
  ctx.stroke();

  ctx.restore();
}

function drawChart() {
  const canvas = $("chart");
  if (!canvas) return;

  const ctx = canvas.getContext("2d");
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;

  if (!rect.width || !rect.height) return;

  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const w = rect.width;
  const h = rect.height;

  const left = 8;
  const right = 58;
  const top = 12;
  const bottom = 29;

  const chartW = w - left - right;
  const chartH = h - top - bottom;
  const chartBottom = top + chartH;

  ctx.clearRect(0, 0, w, h);

  const values = candles.flatMap(c => [c.high, c.low]);

  if (chartLevels) {
    values.push(
      chartLevels.entry,
      chartLevels.target,
      chartLevels.sl
    );

    if (chartLevels.exit !== null) {
      values.push(chartLevels.exit);
    }
  }

  markers.forEach(marker => values.push(marker.price));

  const rawMax = Math.max(...values);
  const rawMin = Math.min(...values);

  const padding = Math.max(
    (rawMax - rawMin) * 0.08,
    price * 0.0005
  );

  const max = rawMax + padding;
  const min = rawMin - padding;
  const range = max - min || 1;

  const y = v =>
    top + ((max - v) / range) * chartH;

  const xStep = chartW / candles.length;

  // Grid
  ctx.strokeStyle = "#15314e";
  ctx.lineWidth = 1;
  ctx.font = "11px Arial";

  for (let i = 0; i <= 5; i++) {
    const gy = top + (chartH / 5) * i;

    ctx.beginPath();
    ctx.moveTo(left, gy);
    ctx.lineTo(left + chartW, gy);
    ctx.stroke();

    const value = max - (range / 5) * i;

    ctx.fillStyle = "#a9c0da";
    ctx.fillText(
      Math.round(value).toLocaleString("en-IN"),
      left + chartW + 6,
      gy + 4
    );
  }

  for (let i = 0; i <= 5; i++) {
    const gx = left + (chartW / 5) * i;

    ctx.beginPath();
    ctx.moveTo(gx, top);
    ctx.lineTo(gx, chartBottom);
    ctx.stroke();
  }

  // Candlesticks
  candles.forEach((c, i) => {
    const cx = left + i * xStep + xStep / 2;

    const up = c.close >= c.open;
    const color = up ? "#16d979" : "#ff4656";

    const candleWidth =
      Math.max(3, Math.min(12, xStep * 0.65));

    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.3;

    ctx.beginPath();
    ctx.moveTo(cx, y(c.high));
    ctx.lineTo(cx, y(c.low));
    ctx.stroke();

    const bodyTop = y(Math.max(c.open, c.close));
    const bodyBottom = y(Math.min(c.open, c.close));

    ctx.fillRect(
      cx - candleWidth / 2,
      bodyTop,
      candleWidth,
      Math.max(2, bodyBottom - bodyTop)
    );
  });

  // Persistent Entry, Target and SL levels
  if (chartLevels) {
    drawLevel(
      ctx, left, chartW, y(chartLevels.entry),
      "#35a9ff",
      `ENTRY ${money(chartLevels.entry)}`
    );

    drawLevel(
      ctx, left, chartW, y(chartLevels.target),
      "#19e65c",
      `TARGET ${money(chartLevels.target)}`
    );

    drawLevel(
      ctx, left, chartW, y(chartLevels.sl),
      "#ff3949",
      `STOP LOSS ${money(chartLevels.sl)}`
    );

    if (chartLevels.exit !== null) {
      drawLevel(
        ctx, left, chartW, y(chartLevels.exit),
        "#ff9635",
        `EXIT ${money(chartLevels.exit)}`
      );
    }
  }

  // Labelled chart events
  markers.slice(-8).forEach(marker => {
    const markerIndex =
      Math.max(0, Math.min(candles.length - 1, marker.index));

    const mx =
      left + markerIndex * xStep + xStep / 2;

    const my = y(marker.price);

    drawEventMarker(
      ctx,
      marker,
      mx,
      my,
      top,
      chartBottom
    );
  });

  // Current price line
  ctx.setLineDash([6, 5]);
  ctx.strokeStyle = "#35a9ff";

  ctx.beginPath();
  ctx.moveTo(left, y(price));
  ctx.lineTo(left + chartW, y(price));
  ctx.stroke();

  ctx.setLineDash([]);

  ctx.fillStyle = "#dcecff";
  ctx.font = "12px Arial";
  ctx.fillText("DEMO CHART", left + 5, h - 7);
}

function drawLevel(ctx, left, chartW, y, color, label) {
  ctx.save();

  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1.5;
  ctx.setLineDash([8, 6]);

  ctx.beginPath();
  ctx.moveTo(left, y);
  ctx.lineTo(left + chartW, y);
  ctx.stroke();

  ctx.setLineDash([]);

  ctx.font = "bold 11px Arial";
  ctx.fillText(label, left + 10, Math.max(12, y - 7));

  ctx.restore();
}

function updateSideUI(side) {
  const prefix = side.type === "CE" ? "ce" : "pe";

  $(prefix + "Status").textContent = side.status;
  $(prefix + "Entry").textContent = money(side.entry);
  $(prefix + "Target").textContent = money(side.target);
  $(prefix + "SL").textContent = money(side.sl);
}

function resetSideUI(prefix) {
  $(prefix + "Status").textContent = "WAITING";
  $(prefix + "Entry").textContent = "--";
  $(prefix + "Target").textContent = "--";
  $(prefix + "SL").textContent = "--";
}

function addHistory(message, color = "#159bff", detail = "") {
  const item = {
    message,
    color,
    detail: detail || "Synthetic educational demo event",
    type: getEventType(message),
    time: new Date().toLocaleTimeString()
  };

  eventLog.unshift(item);

  if (eventLog.length > 30) {
    eventLog.pop();
  }

  refreshEventDisplay();
}

function notifyUser(message) {
  if (
    alertsEnabled &&
    "Notification" in window &&
    Notification.permission === "granted"
  ) {
    new Notification("AI TRADE BY DARSHAN - DEMO", {
      body: message
    });
  }
}

function event(message, color, detail = "") {
  lastEvent = message;

  addHistory(message, color, detail);
  notifyUser(message);
}

function startDemoSide(type) {
  if (activeSide) {
    event(
      "Another demo scenario is already active",
      "#ffd323"
    );
    return;
  }

  const entry = price;
  const distance = Math.max(price * 0.0012, 10);

  activeSide = {
    type,
    entry,
    target: type === "CE"
      ? entry + distance
      : entry - distance,

    sl: type === "CE"
      ? entry - distance * 0.65
      : entry + distance * 0.65,

    status: "MONITORING",
    adverseCount: 0
  };

  chartLevels = {
    entry: activeSide.entry,
    target: activeSide.target,
    sl: activeSide.sl,
    exit: null
  };

  updateSideUI(activeSide);

  const color =
    type === "CE" ? "#19e65c" : "#ff3949";

  addChartMarker(`BUY ${type}`, color, price);

  event(
    `DEMO BUY ${type} STARTED`,
    color,
    `Entry ${money(entry)} | Target ${money(activeSide.target)} | SL ${money(activeSide.sl)}`
  );

  drawChart();
}

function closeDemo(reason) {
  if (!activeSide) {
    event(
      "No active demo scenario to close",
      "#ffd323"
    );
    return;
  }

  const old = activeSide;
  old.status = reason;

  updateSideUI(old);

  let color = "#ff9635";
  let label = "EARLY EXIT";

  if (reason === "TARGET ACHIEVED") {
    color = "#19e65c";
    label = "TARGET HIT";
  } else if (reason === "STOP LOSS") {
    color = "#ff3949";
    label = "SL HIT";
  }

  if (chartLevels && reason === "EARLY EXIT") {
    chartLevels.exit = price;
  }

  addChartMarker(label, color, price);

  const detail =
    `Entry ${money(old.entry)} | Target ${money(old.target)} | SL ${money(old.sl)}` +
    (reason === "EARLY EXIT" ? ` | Exit ${money(price)}` : "");

  event(
    `${old.type} DEMO - ${reason}`,
    color,
    detail
  );

  activeSide = null;
  drawChart();
}

// Automatic synthetic demo exit
function checkAutoExit(c) {
  if (!activeSide) return;

  const side = activeSide;

  if (side.type === "CE") {
    if (c.low <= side.sl) {
      closeDemo("STOP LOSS");
      return;
    }

    if (c.high >= side.target) {
      closeDemo("TARGET ACHIEVED");
      return;
    }

    if (c.close < c.open) {
      side.adverseCount++;
    } else {
      side.adverseCount = 0;
    }

  } else {
    if (c.high >= side.sl) {
      closeDemo("STOP LOSS");
      return;
    }

    if (c.low <= side.target) {
      closeDemo("TARGET ACHIEVED");
      return;
    }

    if (c.close > c.open) {
      side.adverseCount++;
    } else {
      side.adverseCount = 0;
    }
  }

  if (side.adverseCount >= 3) {
    closeDemo("EARLY EXIT");
  }
}

function resetDemo() {
  activeSide = null;
  chartLevels = null;
  markers = [];
  eventLog = [];

  resetSideUI("ce");
  resetSideUI("pe");

  refreshEventDisplay();

  event(
    "Dashboard reset",
    "#159bff",
    "Demo dashboard reset successfully"
  );

  drawChart();
}

function tick() {
  if (paused) return;

  addCandle();

  const latestCandle =
    candles[candles.length - 1];

  updateMarket();
  checkAutoExit(latestCandle);
  drawChart();
}

// Demo controls
$("testCE").addEventListener("click", () => {
  startDemoSide("CE");
});

$("testPE").addEventListener("click", () => {
  startDemoSide("PE");
});

$("testEarly").addEventListener("click", () => {
  closeDemo("EARLY EXIT");
});

$("testTarget").addEventListener("click", () => {
  closeDemo("TARGET ACHIEVED");
});

$("testSL").addEventListener("click", () => {
  closeDemo("STOP LOSS");
});

$("resetDemo").addEventListener("click", resetDemo);

// Dashboard view filter
if ($("signalView")) {
  $("signalView").addEventListener("change", () => {
    refreshEventDisplay();
  });
}

// Index selector
$("indexSelect").addEventListener("change", e => {
  indexName = e.target.value;
  price = bases[indexName];
  startPrice = price;

  initChart();
  resetDemo();
  updateMarket();
  drawChart();
});

// Timeframe display
$("timeframe").addEventListener("change", e => {
  event(
    `Demo timeframe display changed to ${e.target.value} minutes`,
    "#159bff"
  );
});

// Pause / Resume
$("settingsBtn").addEventListener("click", () => {
  paused = !paused;

  $("monitorStatus").textContent =
    paused ? "Paused" : "Monitoring...";

  $("settingsBtn").textContent =
    paused ? "▶" : "⚙";

  event(
    paused ? "Demo simulator paused" : "Demo simulator resumed",
    "#159bff"
  );
});

// Browser notifications
$("notifyBtn").addEventListener("click", async () => {
  if (!("Notification" in window)) {
    $("alertState").textContent = "N/A";
    return;
  }

  if (Notification.permission === "granted") {
    alertsEnabled = !alertsEnabled;

  } else if (Notification.permission !== "denied") {
    const permission =
      await Notification.requestPermission();

    alertsEnabled = permission === "granted";
  }

  $("alertState").textContent =
    alertsEnabled ? "ON" : "OFF";

  event(
    alertsEnabled
      ? "Browser demo alerts enabled"
      : "Browser demo alerts disabled",
    "#159bff"
  );
});

// Resize
window.addEventListener("resize", drawChart);

// Start simulator
initChart();
updateMarket();
drawChart();
refreshEventDisplay();

setInterval(tick, 3000);
