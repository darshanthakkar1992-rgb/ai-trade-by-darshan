/* AI TRADE BY DARSHAN — Angel-style chart engine
 * Powered by TradingView Lightweight Charts 5.4.0.
 * Read-only visual layer: does not alter signals, scanner or paper-trading logic.
 */
(function () {
  "use strict";

  const LWC = window.LightweightCharts;
  if (!LWC || typeof LWC.createChart !== "function") {
    console.warn("Lightweight Charts unavailable; legacy canvas chart will remain active.");
    return;
  }

  let chart = null;
  let container = null;
  let fallbackCanvas = null;
  let mainSeries = null;
  let volumeSeries = null;
  let emaSeries = {};
  let candles = [];
  let dataByTime = new Map();
  let currentType = "candles";
  let volumeVisible = true;
  let drawingMode = null;
  let trendStart = null;
  let horizontalLines = [];
  let trendLines = [];
  let latestPriceLine = null;
  let activeScope = "";
  let initialized = false;
  let onCrosshair = function () {};

  const palette = {
    background: "#06172b",
    text: "#a9c0da",
    grid: "rgba(73, 105, 137, 0.18)",
    border: "#294563",
    green: "#19e65c",
    red: "#ff3949",
    blue: "#159bff",
    yellow: "#ffd323",
    orange: "#ff9b45"
  };

  const fmt = value => Number(value).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });

  function toTime(value) {
    const ms = typeof value === "number" ? value : Date.parse(value || "");
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }

  function normalizeRows(rows) {
    const byTime = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      const time = toTime(row.timestamp);
      const open = Number(row.open);
      const high = Number(row.high);
      const low = Number(row.low);
      const close = Number(row.close);
      const volume = Math.max(0, Number(row.volume) || 0);
      if (!time || ![open, high, low, close].every(Number.isFinite) ||
          high < low || high < Math.max(open, close) || low > Math.min(open, close)) continue;
      byTime.set(time, { time, open, high, low, close, volume, timestamp: row.timestamp });
    }
    return [...byTime.values()].sort((a, b) => a.time - b.time);
  }

  function emaData(period) {
    const multiplier = 2 / (period + 1);
    let value = null;
    const result = [];
    for (let i = 0; i < candles.length; i++) {
      const close = candles[i].close;
      value = value === null ? close : close * multiplier + value * (1 - multiplier);
      if (i >= period - 1) result.push({ time: candles[i].time, value });
    }
    return result;
  }

  function addMainSeries() {
    clearDrawings();
    if (mainSeries) {
      chart.removeSeries(mainSeries);
      mainSeries = null;
    }
    const priceFormat = { type: "price", precision: 2, minMove: 0.05 };
    if (currentType === "bars") {
      mainSeries = chart.addSeries(LWC.BarSeries, {
        upColor: palette.green,
        downColor: palette.red,
        thinBars: false,
        openVisible: true,
        priceFormat,
        lastValueVisible: true,
        priceLineVisible: false
      });
      mainSeries.setData(candles.map(c => ({
        time: c.time, open: c.open, high: c.high, low: c.low, close: c.close
      })));
    } else if (currentType === "line") {
      mainSeries = chart.addSeries(LWC.LineSeries, {
        color: palette.blue,
        lineWidth: 2,
        crosshairMarkerVisible: true,
        crosshairMarkerRadius: 4,
        priceFormat,
        lastValueVisible: true,
        priceLineVisible: false
      });
      mainSeries.setData(candles.map(c => ({ time: c.time, value: c.close })));
    } else {
      mainSeries = chart.addSeries(LWC.CandlestickSeries, {
        upColor: palette.green,
        downColor: palette.red,
        borderUpColor: palette.green,
        borderDownColor: palette.red,
        wickUpColor: palette.green,
        wickDownColor: palette.red,
        priceFormat,
        lastValueVisible: true,
        priceLineVisible: false
      });
      mainSeries.setData(candles.map(c => ({
        time: c.time, open: c.open, high: c.high, low: c.low, close: c.close
      })));
    }
    refreshPriceLine();
    refreshEma();
  }

  function refreshPriceLine() {
    if (latestPriceLine && mainSeries) {
      try { mainSeries.removePriceLine(latestPriceLine); } catch (_) {}
    }
    latestPriceLine = null;
    if (!mainSeries || !candles.length) return;
    const last = candles[candles.length - 1];
    const first = candles[0];
    latestPriceLine = mainSeries.createPriceLine({
      price: last.close,
      color: last.close >= first.open ? palette.green : palette.red,
      lineWidth: 1,
      lineStyle: LWC.LineStyle.Dashed,
      axisLabelVisible: true,
      title: "LTP"
    });
  }

  function refreshEma() {
    for (const period of [9, 20, 50]) {
      const existing = emaSeries[period];
      if (existing) {
        chart.removeSeries(existing);
        delete emaSeries[period];
      }
      const button = document.querySelector('[data-ema="' + period + '"]');
      if (!button || button.getAttribute("aria-pressed") !== "true" || candles.length < period) continue;
      const color = period === 9 ? palette.yellow : period === 20 ? palette.blue : palette.orange;
      const series = chart.addSeries(LWC.LineSeries, {
        color,
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
        title: "EMA " + period
      });
      series.setData(emaData(period));
      emaSeries[period] = series;
    }
  }

  function refreshVolume() {
    if (!volumeSeries) return;
    volumeSeries.setData(candles.map(c => ({
      time: c.time,
      value: volumeVisible ? c.volume : 0,
      color: c.close >= c.open ? "rgba(25,230,92,0.42)" : "rgba(255,57,73,0.42)"
    })));
  }

  function setCrosshairCandle(time) {
    const candle = time === undefined || time === null ? null : dataByTime.get(Number(time));
    onCrosshair(candle || null);
  }

  function setActive(button, active) {
    if (!button) return;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", active ? "true" : "false");
  }

  function setDrawingMode(tool) {
    drawingMode = tool || null;
    trendStart = null;
    const horizontalButton = document.getElementById("chartDrawHorizontal");
    const trendButton = document.getElementById("chartDrawTrendline");
    setActive(horizontalButton, drawingMode === "horizontal");
    setActive(trendButton, drawingMode === "trendline");
    if (horizontalButton) horizontalButton.textContent =
      drawingMode === "horizontal" ? "TAP CHART TO PLACE" : "＋ H-LINE";
    if (trendButton) trendButton.textContent =
      drawingMode === "trendline" ? (trendStart ? "SELECT SECOND POINT" : "SELECT 2 POINTS") : "／ TRENDLINE";
    if (container) container.style.cursor = drawingMode ? "crosshair" : "default";
  }

  function clearDrawings() {
    for (const line of horizontalLines) {
      try { mainSeries.removePriceLine(line); } catch (_) {}
    }
    horizontalLines = [];
    for (const series of trendLines) {
      try { chart.removeSeries(series); } catch (_) {}
    }
    trendLines = [];
    setDrawingMode(null);
  }

  function bindControls() {
    const type = document.getElementById("chartType");
    type?.addEventListener("change", () => {
      currentType = type.value || "candles";
      const range = chart.timeScale().getVisibleLogicalRange();
      addMainSeries();
      if (range) {
        try { chart.timeScale().setVisibleLogicalRange(range); } catch (_) {}
      }
    });

    document.querySelectorAll("[data-ema]").forEach(button => {
      button.addEventListener("click", () => {
        const active = button.getAttribute("aria-pressed") !== "true";
        setActive(button, active);
        refreshEma();
      });
    });

    const volumeButton = document.getElementById("chartVolumeToggle");
    volumeButton?.addEventListener("click", () => {
      volumeVisible = !volumeVisible;
      setActive(volumeButton, volumeVisible);
      refreshVolume();
    });

    document.querySelectorAll("[data-chart-range]").forEach(button => {
      button.addEventListener("click", () => setRange(button.dataset.chartRange, button));
    });

    document.getElementById("chartZoomIn")?.addEventListener("click", () => zoom(0.8));
    document.getElementById("chartZoomOut")?.addEventListener("click", () => zoom(1.25));
    document.getElementById("chartLatest")?.addEventListener("click", () => {
      setRange("1D", document.querySelector('[data-chart-range="1D"]'));
      chart.timeScale().scrollToRealTime();
    });
    document.getElementById("chartDrawHorizontal")?.addEventListener("click", () =>
      setDrawingMode(drawingMode === "horizontal" ? null : "horizontal"));
    document.getElementById("chartDrawTrendline")?.addEventListener("click", () =>
      setDrawingMode(drawingMode === "trendline" ? null : "trendline"));
    document.getElementById("chartClearDrawings")?.addEventListener("click", clearDrawings);
  }

  function zoom(factor) {
    const scale = chart.timeScale();
    const range = scale.getVisibleLogicalRange();
    if (!range) return;
    const center = (range.from + range.to) / 2;
    const half = Math.max(5, (range.to - range.from) * factor / 2);
    scale.setVisibleLogicalRange({ from: center - half, to: center + half });
  }

  function setRange(value, button) {
    document.querySelectorAll("[data-chart-range]").forEach(node => setActive(node, node === button));
    if (!candles.length) return;
    const last = candles[candles.length - 1].time;
    if (value === "ALL") {
      chart.timeScale().fitContent();
      return;
    }
    const duration = value === "1D" ? 24 * 60 * 60 :
      value === "1W" ? 7 * 24 * 60 * 60 : 30 * 24 * 60 * 60;
    const first = candles[0].time;
    chart.timeScale().setVisibleRange({
      from: Math.max(first, last - duration),
      to: last + Math.max(60, duration * 0.015)
    });
  }

  function update(rows, meta) {
    if (!initialized || !chart) return;
    const next = normalizeRows(rows);
    const scope = String(meta?.index || "") + "|" + String(meta?.interval || "");
    const scopeChanged = scope !== activeScope;
    if (scopeChanged) {
      clearDrawings();
      activeScope = scope;
    }
    if (!next.length) {
      candles = [];
      dataByTime.clear();
      mainSeries.setData([]);
      volumeSeries.setData([]);
      for (const period of [9, 20, 50]) {
        if (emaSeries[period]) {
          chart.removeSeries(emaSeries[period]);
          delete emaSeries[period];
        }
      }
      if (latestPriceLine) {
        try { mainSeries.removePriceLine(latestPriceLine); } catch (_) {}
        latestPriceLine = null;
      }
      return;
    }

    const oldCount = candles.length;
    const oldRange = chart.timeScale().getVisibleLogicalRange();
    const wasAtLatest = !oldRange || oldRange.to >= oldCount - 2;
    candles = next;
    dataByTime = new Map(candles.map(c => [c.time, c]));

    if (currentType === "line") {
      mainSeries.setData(candles.map(c => ({ time: c.time, value: c.close })));
    } else {
      mainSeries.setData(candles.map(c => ({
        time: c.time, open: c.open, high: c.high, low: c.low, close: c.close
      })));
    }
    refreshVolume();
    refreshPriceLine();
    refreshEma();

    if (oldCount === 0 || scopeChanged) {
      setRange("1D", document.querySelector('[data-chart-range="1D"]'));
    } else if (wasAtLatest) chart.timeScale().scrollToRealTime();
    else if (oldRange) {
      try { chart.timeScale().setVisibleLogicalRange(oldRange); } catch (_) {}
    }
  }

  function init(options) {
    if (initialized) return true;
    container = document.getElementById(options?.containerId || "chart-engine");
    fallbackCanvas = document.getElementById(options?.canvasId || "chart");
    if (!container) return false;
    onCrosshair = typeof options?.onCrosshair === "function" ? options.onCrosshair : function () {};

    try {
      chart = LWC.createChart(container, {
        autoSize: true,
        layout: {
          background: { type: "solid", color: palette.background },
          textColor: palette.text,
          fontFamily: "Arial, Helvetica, sans-serif",
          attributionLogo: true
        },
        grid: {
          vertLines: { color: palette.grid },
          horzLines: { color: palette.grid }
        },
        rightPriceScale: {
          borderColor: palette.border,
          scaleMargins: { top: 0.08, bottom: 0.19 },
          entireTextOnly: true
        },
        timeScale: {
          borderColor: palette.border,
          timeVisible: true,
          secondsVisible: false,
          rightOffset: 7,
          barSpacing: 8,
          minBarSpacing: 2,
          tickMarkFormatter: time => {
            if (typeof time !== "number") return "";
            return new Intl.DateTimeFormat("en-IN", {
              timeZone: "Asia/Kolkata",
              day: "2-digit",
              month: "short",
              hour: "2-digit",
              minute: "2-digit",
              hourCycle: "h23"
            }).format(new Date(time * 1000));
          }
        },
        localization: {
          locale: "en-IN",
          timeFormatter: time => {
            const stamp = typeof time === "number" ? time : 0;
            return stamp ? new Intl.DateTimeFormat("en-IN", {
              timeZone: "Asia/Kolkata",
              dateStyle: "medium",
              timeStyle: "short"
            }).format(new Date(stamp * 1000)) + " IST" : "";
          }
        },
        crosshair: {
          mode: LWC.CrosshairMode.Magnet,
          vertLine: { color: "#9bb4d1", width: 1, style: LWC.LineStyle.Dashed, labelBackgroundColor: "#173b60" },
          horzLine: { color: "#9bb4d1", width: 1, style: LWC.LineStyle.Dashed, labelBackgroundColor: "#173b60" }
        },
        handleScroll: {
          mouseWheel: true,
          pressedMouseMove: true,
          horzTouchDrag: true,
          vertTouchDrag: false
        },
        handleScale: {
          mouseWheel: true,
          pinch: true,
          axisPressedMouseMove: { time: true, price: true },
          axisDoubleClickReset: true
        },
        kineticScroll: { mouse: true, touch: true }
      });

      mainSeries = chart.addSeries(LWC.CandlestickSeries, {
        upColor: palette.green,
        downColor: palette.red,
        borderUpColor: palette.green,
        borderDownColor: palette.red,
        wickUpColor: palette.green,
        wickDownColor: palette.red,
        priceFormat: { type: "price", precision: 2, minMove: 0.05 },
        lastValueVisible: true,
        priceLineVisible: false
      });
      volumeSeries = chart.addSeries(LWC.HistogramSeries, {
        priceScaleId: "volume",
        priceFormat: { type: "volume" },
        base: 0,
        lastValueVisible: false,
        priceLineVisible: false
      });
      chart.priceScale("volume").applyOptions({
        scaleMargins: { top: 0.82, bottom: 0 },
        visible: false
      });

      chart.subscribeCrosshairMove(param => setCrosshairCandle(param?.time));
      chart.subscribeClick(param => {
        if (!drawingMode || !param?.point || !mainSeries) return;
        const value = Number(mainSeries.coordinateToPrice(param.point.y));
        const time = typeof param.time === "number" ? param.time : Number(param.time);
        if (!Number.isFinite(value) || !Number.isFinite(time)) return;

        if (drawingMode === "horizontal") {
          const line = mainSeries.createPriceLine({
            price: value,
            color: palette.yellow,
            lineWidth: 1,
            lineStyle: LWC.LineStyle.Dashed,
            axisLabelVisible: true,
            title: "LEVEL"
          });
          horizontalLines.push(line);
          setDrawingMode(null);
          return;
        }

        if (drawingMode === "trendline") {
          const point = { time, value };
          if (!trendStart) {
            trendStart = point;
            const button = document.getElementById("chartDrawTrendline");
            if (button) button.textContent = "SELECT SECOND POINT";
            return;
          }
          if (trendStart.time === point.time) return;
          const points = [trendStart, point].sort((a, b) => a.time - b.time);
          const lineSeries = chart.addSeries(LWC.LineSeries, {
            color: palette.orange,
            lineWidth: 2,
            lineStyle: LWC.LineStyle.Solid,
            priceLineVisible: false,
            lastValueVisible: false,
            crosshairMarkerVisible: false,
            title: "TRENDLINE"
          });
          lineSeries.setData(points);
          trendLines.push(lineSeries);
          setDrawingMode(null);
        }
      });

      bindControls();
      initialized = true;
      container.hidden = false;
      container.style.display = "block";
      if (fallbackCanvas) fallbackCanvas.style.display = "none";
      setActive(document.getElementById("chartVolumeToggle"), true);
      document.querySelectorAll("[data-ema]").forEach(button => {
        setActive(button, button.getAttribute("aria-pressed") === "true");
      });
      requestAnimationFrame(() => {
        chart.timeScale().fitContent();
        if (candles.length) chart.timeScale().scrollToRealTime();
      });
      return true;
    } catch (error) {
      console.error("Chart engine initialization failed; using legacy chart.", error);
      try { chart?.remove(); } catch (_) {}
      chart = null;
      initialized = false;
      if (container) container.style.display = "none";
      if (fallbackCanvas) fallbackCanvas.style.display = "block";
      return false;
    }
  }

  window.DarshanChart = {
    init,
    update,
    isReady: () => initialized,
    getVersion: () => "5.4.0"
  };
})();