"use strict";

(function (root) {
  function analyze(rawCandles, side, options = {}) {
    if (!Array.isArray(rawCandles) || rawCandles.length < 24) {
      return { valid: false, reason: "PRICE_ACTION_HISTORY_NOT_READY" };
    }
    const bars = rawCandles.map(row => ({
      time: Date.parse(row[0]), open: Number(row[1]), high: Number(row[2]),
      low: Number(row[3]), close: Number(row[4])
    })).filter(bar => Number.isFinite(bar.time) &&
      [bar.open, bar.high, bar.low, bar.close].every(Number.isFinite) &&
      bar.high >= Math.max(bar.open, bar.close) &&
      bar.low <= Math.min(bar.open, bar.close) && bar.high >= bar.low);
    if (bars.length < 24) return { valid: false, reason: "PRICE_ACTION_HISTORY_NOT_READY" };
    const lookback = Math.min(20, bars.length - 3);
    const setup = bars.slice(-(lookback + 3), -3);
    const breakout = bars.at(-3);
    const retest = bars.at(-2);
    const confirm = bars.at(-1);
    if (setup.length < 20) return { valid: false, reason: "PRICE_ACTION_HISTORY_NOT_READY" };
    const tolerance = Number(options.tolerancePct ?? 0.15) / 100;
    if (side === "BULLISH") {
      const level = Math.max(...setup.map(bar => bar.high));
      const breakoutOK = breakout.close > level && breakout.close > breakout.open;
      const retestOK = retest.low <= level * (1 + tolerance) && retest.close >= level;
      const confirmOK = confirm.close > confirm.open && confirm.close > retest.high && confirm.close > level;
      return breakoutOK && retestOK && confirmOK
        ? { valid: true, side, level, reason: "BREAKOUT_RETEST_CONFIRMED" }
        : { valid: false, side, level, reason: "BREAKOUT_RETEST_CONFIRMATION_PENDING" };
    }
    if (side === "BEARISH") {
      const level = Math.min(...setup.map(bar => bar.low));
      const breakoutOK = breakout.close < level && breakout.close < breakout.open;
      const retestOK = retest.high >= level * (1 - tolerance) && retest.close <= level;
      const confirmOK = confirm.close < confirm.open && confirm.close < retest.low && confirm.close < level;
      return breakoutOK && retestOK && confirmOK
        ? { valid: true, side, level, reason: "BREAKDOWN_RETEST_CONFIRMED" }
        : { valid: false, side, level, reason: "BREAKDOWN_RETEST_CONFIRMATION_PENDING" };
    }
    return { valid: false, reason: "NO_CLEAR_DIRECTION_FOR_PRICE_ACTION" };
  }

  root.MultiIndexPriceAction = Object.freeze({ analyze });
})(typeof window !== "undefined" ? window : globalThis);
