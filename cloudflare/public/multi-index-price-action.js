"use strict";

(function (root) {
  const IST_DAY = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
  });
  const IST_PARTS = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", weekday: "short", hour: "2-digit", minute: "2-digit",
    hourCycle: "h23"
  });
  const VALID_WEEKDAYS = new Set(["Mon", "Tue", "Wed", "Thu", "Fri"]);

  function currentCashSessionBars(bars, now, interval) {
    const today = IST_DAY.format(new Date(now));
    const intervalMs = interval * 60000;
    return bars.filter(bar => {
      const start = new Date(bar.time);
      const end = new Date(bar.time + intervalMs - 1);
      const from = Object.fromEntries(IST_PARTS.formatToParts(start).map(part => [part.type, part.value]));
      const to = Object.fromEntries(IST_PARTS.formatToParts(end).map(part => [part.type, part.value]));
      const startMinute = Number(from.hour) * 60 + Number(from.minute);
      const endMinute = Number(to.hour) * 60 + Number(to.minute);
      return IST_DAY.format(start) === today && IST_DAY.format(end) === today &&
        VALID_WEEKDAYS.has(from.weekday) && from.weekday === to.weekday &&
        startMinute >= 555 && endMinute < 930;
    });
  }

  function trendBasedRewardRisk(side, context, fallback) {
    const diagnostics = context?.biasDiagnostics;
    const rsi = Number(context?.rsi);
    const adx = Number(diagnostics?.adx);
    if (!context || !diagnostics || !Number.isFinite(rsi) || !Number.isFinite(adx)) {
      return { rewardRisk: fallback, score: null, maxScore: 10, method: "BASE_RISK_MULTIPLE" };
    }

    const bullish = side === "BULLISH";
    const checks = [
      bullish ? diagnostics.closeAboveEma20 === true : diagnostics.closeBelowEma20 === true,
      bullish ? diagnostics.ema20AboveEma50 === true : diagnostics.ema20BelowEma50 === true,
      bullish ? rsi >= 56 && rsi <= 68 : rsi <= 44 && rsi >= 32,
      bullish ? diagnostics.macdBullish === true : diagnostics.macdBearish === true,
      adx >= 20,
      adx >= 25,
      adx >= 30,
      context.futuresAligned === true,
      context.futuresVolumeOK === true,
      context.breadthAligned === true
    ];
    const score = checks.filter(Boolean).length;
    const rewardRisk = score >= 9 ? 2.5
      : score >= 8 ? 2.25
        : score >= 6 ? 2
          : score >= 5 ? 1.75 : Math.max(1.5, fallback);
    return { rewardRisk, score, maxScore: checks.length, method: "TREND_STRENGTH_CONFIRMED" };
  }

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
    const baseRewardRisk = Number(options.rewardRisk ?? 1.5);
    const targetProfile = trendBasedRewardRisk(side, options.trendContext, baseRewardRisk);
    const rewardRisk = targetProfile.rewardRisk;

    // Previous-session levels come from the independently validated 5-minute
    // cash-session history. When supplied, do not trade against a breached level
    // until a completed-candle reclaim/retest (or rejection/retest) is confirmed.
    const previous = options.previousSessionLevels;
    if (previous != null) {
      const previousDate = String(previous.date || "");
      const pdh = Number(previous.high);
      const pdl = Number(previous.low);
      const today = IST_DAY.format(new Date(now));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(previousDate) || previousDate >= today ||
          !Number.isFinite(pdh) || !Number.isFinite(pdl) || pdh <= pdl || pdl <= 0) {
        return { valid: false, side, reason: "PREVIOUS_SESSION_LEVELS_INVALID" };
      }
      const sessionBars = currentCashSessionBars(bars, now, interval);
      if (!sessionBars.length) {
        return {
          valid: false, side, previousSessionDate: previousDate,
          reason: "PREVIOUS_SESSION_LEVELS_SESSION_CANDLES_NOT_READY"
        };
      }

      if (side === "BULLISH" && sessionBars.some(bar => bar.low < pdl)) {
        const reclaimBreakout = breakout.close > pdl && breakout.close > breakout.open;
        const reclaimRetest = retest.low <= pdl * (1 + tolerance) && retest.close >= pdl;
        const reclaimConfirm = confirm.close > confirm.open &&
          confirm.close > retest.high && confirm.close > pdl;
        if (!reclaimBreakout || !reclaimRetest || !reclaimConfirm) {
          return {
            valid: false, side, level: pdl, previousSessionDate: previousDate,
            previousSessionHigh: pdh, previousSessionLow: pdl,
            reason: "PDL_RECLAIM_RETEST_REQUIRED"
          };
        }
      }

      if (side === "BEARISH" && sessionBars.some(bar => bar.high > pdh)) {
        const rejectionBreakdown = breakout.close < pdh && breakout.close < breakout.open;
        const rejectionRetest = retest.high >= pdh * (1 - tolerance) && retest.close <= pdh;
        const rejectionConfirm = confirm.close < confirm.open &&
          confirm.close < retest.low && confirm.close < pdh;
        if (!rejectionBreakdown || !rejectionRetest || !rejectionConfirm) {
          return {
            valid: false, side, level: pdh, previousSessionDate: previousDate,
            previousSessionHigh: pdh, previousSessionLow: pdl,
            reason: "PDH_REJECTION_RETEST_REQUIRED"
          };
        }
      }
    }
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
        targetStrengthScore: targetProfile.score,
        targetStrengthMax: targetProfile.maxScore,
        targetMethod: targetProfile.method,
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
