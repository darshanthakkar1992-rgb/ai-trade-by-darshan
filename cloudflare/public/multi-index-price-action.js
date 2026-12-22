"use strict";

(function (root) {
  function analyze(rawCandles, side, options = {}) {
    const interval = Number(options.interval || 5);
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    if (!Array.isArray(rawCandles) || rawCandles.length < 24 ||
        !Number.isFinite(interval) || interval <= 0) {
      return { valid: false, reason: "PRICE_ACTION_HISTORY_NOT_READY" };
    }
    // Only exchange-completed candles may confirm a breakout, retest or entry.
    // Scanner rows are normalized objects; the standalone chart/tests also
    // use Upstox's native array shape. Accept both without changing the strategy.
    const bars = rawCandles.map(row => {
      if (Array.isArray(row)) {
        return {
          time: Date.parse(row[0]), open: Number(row[1]), high: Number(row[2]),
          low: Number(row[3]), close: Number(row[4])
        };
      }
      if (row && typeof row === "object") {
        return {
          time: Date.parse(row.timestamp || row.time || ""),
          open: Number(row.open), high: Number(row.high),
          low: Number(row.low), close: Number(row.close)
        };
      }
      return null;
    }).filter(bar => bar && Number.isFinite(bar.time) &&
      bar.time + interval * 60000 <= now &&
      [bar.open, bar.high, bar.low, bar.close].every(Number.isFinite) &&
      bar.high >= Math.max(bar.open, bar.close) &&
      bar.low <= Math.min(bar.open, bar.close) && bar.high >= bar.low);
    if (bars.length < 24) return { valid: false, reason: "COMPLETED_CANDLE_HISTORY_NOT_READY" };
    const lookback = Math.min(20, bars.length - 3);
    const setup = bars.slice(-(lookback + 3), -3);
    const breakout = bars.at(-3);
    const retest = bars.at(-2);
    const confirm = bars.at(-1);
    if (setup.length < 20) return { valid: false, reason: "PRICE_ACTION_HISTORY_NOT_READY" };
    const tolerance = Number(options.tolerancePct ?? 0.15) / 100;
    const maxRiskPct = Number(options.maxRiskPct ?? 1);
    const rewardRisk = Number(options.rewardRisk ?? 1.5);
    function riskPlan(entry, stopLoss, level) {
      const risk = Math.abs(entry - stopLoss);
      const riskPct = entry > 0 ? risk / entry * 100 : Infinity;
      if (!Number.isFinite(risk) || risk <= 0 || !Number.isFinite(riskPct) ||
          riskPct > maxRiskPct || !Number.isFinite(rewardRisk) || rewardRisk < 1) {
        return { valid: false, side, level, reason: "PRICE_RISK_OUTSIDE_LIMIT" };
      }
      const target = side === "BULLISH"
        ? entry + risk * rewardRisk : entry - risk * rewardRisk;
      if (!(side === "BULLISH" ? stopLoss < entry && target > entry : stopLoss > entry && target < entry)) {
        return { valid: false, side, level, reason: "INVALID_RISK_REWARD_PLAN" };
      }
      return {
        valid: true, side, level, entry, stopLoss, target,
        riskPct: Number(riskPct.toFixed(3)), rewardRisk,
        reason: side === "BULLISH" ? "BREAKOUT_RETEST_CONFIRMED" : "BREAKDOWN_RETEST_CONFIRMED"
      };
    }
    if (side === "BULLISH") {
      const level = Math.max(...setup.map(bar => bar.high));
      const breakoutOK = breakout.close > level && breakout.close > breakout.open;
      const retestOK = retest.low <= level * (1 + tolerance) && retest.close >= level;
      const confirmOK = confirm.close > confirm.open && confirm.close > retest.high && confirm.close > level;
      if (!breakoutOK || !retestOK || !confirmOK) {
        return { valid: false, side, level, reason: "BREAKOUT_RETEST_CONFIRMATION_PENDING" };
      }
      return riskPlan(confirm.close, retest.low, level);
    }
    if (side === "BEARISH") {
      const level = Math.min(...setup.map(bar => bar.low));
      const breakoutOK = breakout.close < level && breakout.close < breakout.open;
      const retestOK = retest.high >= level * (1 - tolerance) && retest.close <= level;
      const confirmOK = confirm.close < confirm.open && confirm.close < retest.low && confirm.close < level;
      if (!breakoutOK || !retestOK || !confirmOK) {
        return { valid: false, side, level, reason: "BREAKDOWN_RETEST_CONFIRMATION_PENDING" };
      }
      return riskPlan(confirm.close, retest.high, level);
    }
    return { valid: false, reason: "NO_CLEAR_DIRECTION_FOR_PRICE_ACTION" };
  }

  root.MultiIndexPriceAction = Object.freeze({ analyze });
})(typeof window !== "undefined" ? window : globalThis);
