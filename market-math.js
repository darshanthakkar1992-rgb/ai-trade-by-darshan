"use strict";

(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.MarketMath = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  function ema(values, period) {
    if (!Array.isArray(values) || values.length < period || period < 1) return null;
    const k = 2 / (period + 1);
    let value = values.slice(0, period).reduce((sum, item) => sum + item, 0) / period;
    for (let i = period; i < values.length; i++) {
      value = values[i] * k + value * (1 - k);
    }
    return value;
  }

  // Wilder RSI, seeded by the first period of price changes.
  function rsi(values, period = 14) {
    if (!Array.isArray(values) || values.length <= period) return null;
    let averageGain = 0;
    let averageLoss = 0;
    for (let i = 1; i <= period; i++) {
      const change = values[i] - values[i - 1];
      if (change > 0) averageGain += change;
      else averageLoss -= change;
    }
    averageGain /= period;
    averageLoss /= period;
    for (let i = period + 1; i < values.length; i++) {
      const change = values[i] - values[i - 1];
      averageGain = (averageGain * (period - 1) + Math.max(change, 0)) / period;
      averageLoss = (averageLoss * (period - 1) + Math.max(-change, 0)) / period;
    }
    if (averageGain === 0 && averageLoss === 0) return 50;
    if (averageLoss === 0) return 100;
    if (averageGain === 0) return 0;
    const relativeStrength = averageGain / averageLoss;
    return 100 - 100 / (1 + relativeStrength);
  }

  function macd(values) {
    if (!Array.isArray(values) || values.length < 34) return null;
    const fast = ema(values, 12);
    const slow = ema(values, 26);
    if (fast === null || slow === null) return null;
    const line = fast - slow;
    const series = [];
    for (let i = 25; i < values.length; i++) {
      series.push(ema(values.slice(0, i + 1), 12) - ema(values.slice(0, i + 1), 26));
    }
    const signal = ema(series, 9);
    return { line, signal, hist: signal === null ? null : line - signal };
  }

  // Wilder ADX from OHLC bars; null until a full 2*period+1-bar warmup exists.
  function adx(bars, period = 14) {
    if (!Array.isArray(bars) || bars.length < period * 2 + 1) return null;
    const trueRanges = [];
    const plusDMs = [];
    const minusDMs = [];
    for (let i = 1; i < bars.length; i++) {
      const current = bars[i];
      const previous = bars[i - 1];
      const upMove = current.high - previous.high;
      const downMove = previous.low - current.low;
      trueRanges.push(Math.max(
        current.high - current.low,
        Math.abs(current.high - previous.close),
        Math.abs(current.low - previous.close)
      ));
      plusDMs.push(upMove > downMove && upMove > 0 ? upMove : 0);
      minusDMs.push(downMove > upMove && downMove > 0 ? downMove : 0);
    }
    let smoothedTR = trueRanges.slice(0, period).reduce((a, b) => a + b, 0);
    let smoothedPlus = plusDMs.slice(0, period).reduce((a, b) => a + b, 0);
    let smoothedMinus = minusDMs.slice(0, period).reduce((a, b) => a + b, 0);
    const dxValues = [];
    for (let i = period - 1; i < trueRanges.length; i++) {
      if (i >= period) {
        smoothedTR = smoothedTR - smoothedTR / period + trueRanges[i];
        smoothedPlus = smoothedPlus - smoothedPlus / period + plusDMs[i];
        smoothedMinus = smoothedMinus - smoothedMinus / period + minusDMs[i];
      }
      const plusDI = smoothedTR ? 100 * smoothedPlus / smoothedTR : 0;
      const minusDI = smoothedTR ? 100 * smoothedMinus / smoothedTR : 0;
      const denominator = plusDI + minusDI;
      dxValues.push(denominator ? 100 * Math.abs(plusDI - minusDI) / denominator : 0);
    }
    if (dxValues.length < period) return null;
    let value = dxValues.slice(0, period).reduce((a, b) => a + b, 0) / period;
    for (let i = period; i < dxValues.length; i++) {
      value = (value * (period - 1) + dxValues[i]) / period;
    }
    return value;
  }

  return { ema, rsi, macd, adx };
});
