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

  // Compare a completed 5-minute futures candle with the same time slot
  // from recent prior sessions. This avoids waiting for 21 candles after
  // today's open and reduces time-of-day volume bias.
  // Compare a completed futures-volume window with the same window from
  // recent prior sessions. The multi-index scanner uses three contiguous
  // 5-minute bars (15 minutes) so one quiet candle cannot veto the whole feed.
  // The legacy dashboard keeps the one-bar default unless it opts in.
  function evaluateIntradayRelativeVolume(rawCandles, now = Date.now(), options = {}) {
    const unavailable = (reason, extra = {}) => ({
      available: false, volumeAvailable: false, volumeOK: false, reason, ...extra
    });
    if (!Array.isArray(rawCandles) || !Number.isFinite(now)) {
      return unavailable("FUTURES_VOLUME_INPUT_INVALID");
    }

    const minimumHistory = Number.isInteger(options.minimumHistoricalSessions)
      ? Math.max(1, options.minimumHistoricalSessions) : 3;
    const maximumHistory = Number.isInteger(options.maximumHistoricalSessions)
      ? Math.max(minimumHistory, options.maximumHistoricalSessions) : 5;
    const maximumAgeMs = Number.isFinite(options.maximumAgeMs)
      ? Math.max(5 * 60000, options.maximumAgeMs) : 10 * 60000;
    const windowBars = Number.isInteger(options.windowBars)
      ? Math.max(1, Math.min(6, options.windowBars)) : 1;
    const sessionEndMinute = [930, 940, 945].includes(Number(options.sessionEndMinute))
      ? Number(options.sessionEndMinute) : 945;
    const formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata", weekday: "short", year: "numeric",
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
      hourCycle: "h23"
    });
    const getParts = timestamp => Object.fromEntries(
      formatter.formatToParts(new Date(timestamp)).map(part => [part.type, part.value])
    );
    const nowParts = getParts(now);
    const today = nowParts.year + "-" + nowParts.month + "-" + nowParts.day;
    const validBars = [];

    for (const row of rawCandles) {
      const timestamp = row?.timestamp ?? row?.[0];
      const time = Date.parse(timestamp || "");
      const open = Number(row?.open ?? row?.[1]);
      const high = Number(row?.high ?? row?.[2]);
      const low = Number(row?.low ?? row?.[3]);
      const close = Number(row?.close ?? row?.[4]);
      const volume = Number(row?.volume ?? row?.[5]);
      if (!Number.isFinite(time) || ![open, high, low, close, volume].every(Number.isFinite) ||
          open <= 0 || high <= 0 || low <= 0 || close <= 0 || volume < 0 ||
          high < Math.max(open, close) || low > Math.min(open, close) || high < low ||
          time + 5 * 60000 > now) continue;

      const parts = getParts(time);
      const minuteOfDay = Number(parts.hour) * 60 + Number(parts.minute);
      if (!["Mon", "Tue", "Wed", "Thu", "Fri"].includes(parts.weekday) ||
          minuteOfDay < 555 || minuteOfDay + 5 > sessionEndMinute ||
          (minuteOfDay - 555) % 5 !== 0) continue;

      validBars.push({
        time,
        day: parts.year + "-" + parts.month + "-" + parts.day,
        slot: Math.floor((minuteOfDay - 555) / 5),
        volume
      });
    }

    validBars.sort((a, b) => a.time - b.time);
    const todayBars = validBars.filter(bar => bar.day === today);
    const latest = todayBars[todayBars.length - 1];
    if (!latest) return unavailable("NO_COMPLETED_CURRENT_SESSION_VOLUME_CANDLE");
    if (now - (latest.time + 5 * 60000) > maximumAgeMs) {
      return unavailable("LATEST_COMPLETED_VOLUME_CANDLE_STALE", {
        latestTime: latest.time, windowBars, windowMinutes: windowBars * 5
      });
    }
    if (latest.volume <= 0) {
      return unavailable("LATEST_COMPLETED_VOLUME_CANDLE_HAS_NO_VOLUME", {
        latestTime: latest.time, windowBars, windowMinutes: windowBars * 5
      });
    }

    const firstSlot = latest.slot - windowBars + 1;
    const currentBySlot = new Map(todayBars.map(bar => [bar.slot, bar]));
    const currentWindow = [];
    for (let slot = firstSlot; slot <= latest.slot; slot++) {
      const bar = currentBySlot.get(slot);
      if (!bar) {
        return unavailable("INCOMPLETE_CURRENT_SESSION_VOLUME_WINDOW", {
          latestTime: latest.time, windowBars, windowMinutes: windowBars * 5,
          availableWindowBars: currentWindow.length
        });
      }
      currentWindow.push(bar);
    }
    const comparisonVolume = currentWindow.reduce((sum, bar) => sum + bar.volume, 0);
    if (!Number.isFinite(comparisonVolume) || comparisonVolume <= 0) {
      return unavailable("CURRENT_SESSION_VOLUME_WINDOW_HAS_NO_VOLUME", {
        latestTime: latest.time, windowBars, windowMinutes: windowBars * 5
      });
    }

    // Compare the same contiguous time window (not just the final 5-minute
    // candle) with up to five prior sessions. Historical windows with missing
    // or zero-volume slots are excluded from the baseline.
    const historicalBySession = new Map();
    for (const bar of validBars) {
      if (bar.day >= today || bar.slot < firstSlot || bar.slot > latest.slot) continue;
      if (!historicalBySession.has(bar.day)) historicalBySession.set(bar.day, new Map());
      historicalBySession.get(bar.day).set(bar.slot, bar);
    }
    const samples = [];
    for (const [day, slots] of historicalBySession) {
      const window = [];
      let complete = true;
      for (let slot = firstSlot; slot <= latest.slot; slot++) {
        const bar = slots.get(slot);
        if (!bar || bar.volume <= 0) { complete = false; break; }
        window.push(bar);
      }
      if (complete && window.length === windowBars) {
        samples.push({
          day,
          endTime: window[window.length - 1].time,
          volume: window.reduce((sum, bar) => sum + bar.volume, 0)
        });
      }
    }
    samples.sort((a, b) => b.endTime - a.endTime);
    const recentSamples = samples.slice(0, maximumHistory);
    if (recentSamples.length < minimumHistory) {
      return unavailable("INSUFFICIENT_SAME_TIME_VOLUME_HISTORY", {
        latestTime: latest.time, latestVolume: latest.volume,
        currentWindowVolume: comparisonVolume,
        historicalSamples: recentSamples.length, requiredSamples: minimumHistory,
        windowBars, windowMinutes: windowBars * 5
      });
    }

    const averageVolume = recentSamples.reduce((sum, item) => sum + item.volume, 0) /
      recentSamples.length;
    if (!Number.isFinite(averageVolume) || averageVolume <= 0) {
      return unavailable("HISTORICAL_VOLUME_BASELINE_INVALID", {
        latestTime: latest.time, historicalSamples: recentSamples.length,
        windowBars, windowMinutes: windowBars * 5
      });
    }
    return {
      available: true,
      volumeAvailable: true,
      volumeOK: comparisonVolume > averageVolume,
      latestTime: latest.time,
      latestVolume: latest.volume,
      comparisonVolume,
      currentWindowVolume: comparisonVolume,
      averageVolume,
      historicalSamples: recentSamples.length,
      slot: latest.slot,
      windowBars,
      windowMinutes: windowBars * 5
    };
  }

  function heavyweightConfirmation(quotes) {
    if (!Array.isArray(quotes) || quotes.length !== 10) {
      return { available: false, confirmedSide: null, reason: "Need all 10 heavyweight quotes" };
    }
    if (quotes.some(q => !Number.isFinite(q.weight) || q.weight <= 0 ||
        !Number.isFinite(q.changePct) || Math.abs(q.changePct) > 25)) {
      return { available: false, confirmedSide: null, reason: "Invalid heavyweight quote data" };
    }
    const weightTotal = quotes.reduce((sum, q) => sum + q.weight, 0);
    const weightedChangePct = quotes.reduce((sum, q) => sum + q.weight * q.changePct, 0) / weightTotal;
    const advancers = quotes.filter(q => q.changePct > 0).length;
    const decliners = quotes.filter(q => q.changePct < 0).length;
    const confirmedSide = weightedChangePct >= 0.05 && advancers >= 6
      ? "BULLISH"
      : weightedChangePct <= -0.05 && decliners >= 6
        ? "BEARISH" : null;
    return {
      available: true,
      confirmedSide,
      weightedChangePct,
      advancers,
      decliners,
      total: quotes.length,
      reason: confirmedSide || "Heavyweight breadth is mixed"
    };
  }

  // Paper-position exit evaluator. Called once per completed 5-minute candle.
  function evaluatePaperExit(position, candle, indicators = {}, options = {}) {
    if (!position || !candle || !["BULLISH", "BEARISH"].includes(position.side)) {
      return { action: "HOLD", reason: null, adverseBars: Number(position?.adverseBars) || 0 };
    }
    const entry = Number(position.entry);
    const target = Number(position.target);
    const stopLoss = Number(position.stopLoss);
    const high = Number(candle.high);
    const low = Number(candle.low);
    const close = Number(candle.close);
    const priorAdverse = Number(position.adverseBars) || 0;
    if (![entry, target, stopLoss, high, low, close].every(Number.isFinite)) {
      return { action: "HOLD", reason: null, adverseBars: priorAdverse, detail: "Invalid candle; no exit decision." };
    }

    // If target and stop are both crossed in one OHLC candle, assume the stop was hit first.
    if (position.side === "BULLISH") {
      if (low <= stopLoss) return { action: "EXIT", reason: "STOP_LOSS", exitPrice: stopLoss, adverseBars: 0, detail: "Stop-loss level touched." };
      if (high >= target) return { action: "EXIT", reason: "TARGET", exitPrice: target, adverseBars: 0, detail: "Target level touched." };
    } else {
      if (high >= stopLoss) return { action: "EXIT", reason: "STOP_LOSS", exitPrice: stopLoss, adverseBars: 0, detail: "Stop-loss level touched." };
      if (low <= target) return { action: "EXIT", reason: "TARGET", exitPrice: target, adverseBars: 0, detail: "Target level touched." };
    }

    if (options.marketClosed === true) {
      return { action: "EXIT", reason: "MARKET_CLOSE", exitPrice: close, adverseBars: 0,
        detail: "Market session ended; position closed at the last completed candle close." };
    }
    if (options.requireFreshVwap === true &&
        (!Number.isFinite(indicators.vwap) || Number(indicators.vwap) <= 0)) {
      return {
        action: "HOLD", reason: null, adverseBars: priorAdverse,
        detail: "Fresh matching futures VWAP unavailable; reversal confirmation deferred."
      };
    }

    const macdHist = Number(indicators.macd?.hist);
    const adverseChecks = position.side === "BULLISH"
      ? [
          close < Number(candle.open),
          Number.isFinite(indicators.e9) && close < indicators.e9,
          Number.isFinite(indicators.e9) && Number.isFinite(indicators.e20) && indicators.e9 < indicators.e20,
          Number.isFinite(indicators.vwap) && close < indicators.vwap,
          Number.isFinite(indicators.rsi) && indicators.rsi < 45,
          Number.isFinite(macdHist) && macdHist < 0
        ]
      : [
          close > Number(candle.open),
          Number.isFinite(indicators.e9) && close > indicators.e9,
          Number.isFinite(indicators.e9) && Number.isFinite(indicators.e20) && indicators.e9 > indicators.e20,
          Number.isFinite(indicators.vwap) && close > indicators.vwap,
          Number.isFinite(indicators.rsi) && indicators.rsi > 55,
          Number.isFinite(macdHist) && macdHist > 0
        ];
    const votes = adverseChecks.filter(Boolean).length;
    const adverseBars = votes >= 4 ? priorAdverse + 1 : 0;
    if (adverseBars >= 2) {
      return { action: "EXIT", reason: "EARLY_EXIT", exitPrice: close, adverseBars, detail: "Reversal confirmed on two consecutive completed candles (" + votes + "/6 checks)." };
    }
    return { action: "HOLD", reason: null, adverseBars, detail: votes + "/6 reversal checks." };
  }

  // Conservative 5-minute signal gate. Missing confirmations always produce WAIT.
  function evaluateLiveSetup(input = {}) {
    const reasons = [];
    const bars = Array.isArray(input.candles) ? input.candles : [];
    const ind = input.indicators || {};
    const oi = input.optionChain || null;
    const hw = input.heavyweights || null;
    const now = Number(input.now) || Date.now();
    const add = message => { if (!reasons.includes(message)) reasons.push(message); };

    if (bars.length < 60) add("Need at least 60 completed 5-minute candles");
    if (bars.some(bar => bar.provisional || bar.localLive)) add("Only exchange-confirmed completed candles are allowed");
    const last = bars[bars.length - 1];
    const validBars = bars.every((bar, index) => {
      if (!bar || !Number.isFinite(Date.parse(bar.timestamp)) ||
          ![bar.open, bar.high, bar.low, bar.close].every(value => Number.isFinite(value) && value > 0) ||
          bar.high < Math.max(bar.open, bar.close) ||
          bar.low > Math.min(bar.open, bar.close) ||
          bar.high < bar.low) return false;
      return index === 0 || Date.parse(bar.timestamp) > Date.parse(bars[index - 1].timestamp);
    });
    if (!validBars) add("Spot candle OHLC / timestamp sequence is invalid");
    const latestTime = last ? Date.parse(last.timestamp) : NaN;
    if (!last || !Number.isFinite(latestTime) ||
        now - latestTime > 10 * 60 * 1000 || latestTime - now > 30 * 1000) {
      add("Spot candle data is stale or unavailable");
    }
    if (![ind.e9, ind.e20, ind.e50, ind.rsi, ind.adx, ind.vwap].every(Number.isFinite) ||
        !ind.macd || !Number.isFinite(ind.macd.hist)) add("Indicator warm-up / data incomplete");
    if (ind.vwap == null) add("Futures-derived VWAP estimate unavailable");
    if (!ind.volumeAvailable) add("Recent futures volume history is incomplete");
    else if (!ind.volumeOK) add("Latest completed futures volume is at or below its 20-candle average");
    if (!oi || !Number.isFinite(oi.pcr) || !Number.isFinite(oi.callDelta) ||
        !Number.isFinite(oi.putDelta) || !Number.isFinite(oi.spot) || oi.spot <= 0 ||
        !Number.isFinite(Date.parse(oi.receivedAt)) ||
        now - Date.parse(oi.receivedAt) > 120000 || now < Date.parse(oi.receivedAt) - 30000) {
      add("Option-chain OI / PCR snapshot missing or stale");
    } else if (last && Math.abs(oi.spot - last.close) / last.close > 0.005) {
      add("Option-chain spot reference does not match NIFTY spot");
    } else if (!Array.isArray(oi.comparedExpiries) || oi.comparedExpiries.length < 2 ||
        new Set(oi.comparedExpiries).size < 2) {
      add("Current + next expiry comparison incomplete");
    }
    const heavyweightTime = hw ? Date.parse(hw.receivedAt || "") : NaN;
    if (!hw || hw.available !== true || !Number.isFinite(heavyweightTime) ||
        now - heavyweightTime > 60000 || heavyweightTime - now > 30000) {
      add("NIFTY heavyweight-stock quote feed is missing or stale");
    } else if (!["BULLISH", "BEARISH"].includes(hw.confirmedSide)) {
      add("Heavyweight-stock breadth is mixed; no direction confirmation");
    }

    if (reasons.length) return { action: "WAIT", side: null, reasons, entry: null, target: null, stopLoss: null };

    const bullishTrend = ind.e9 > ind.e20 && ind.e20 > ind.e50 &&
      last.close > ind.vwap && ind.rsi >= 53 && ind.rsi <= 68 &&
      ind.macd.hist > 0 && ind.adx >= 18;
    const bearishTrend = ind.e9 < ind.e20 && ind.e20 < ind.e50 &&
      last.close < ind.vwap && ind.rsi <= 47 && ind.rsi >= 32 &&
      ind.macd.hist < 0 && ind.adx >= 18;

    const prior = bars.slice(-14, -2);
    const breakout = bars[bars.length - 2];
    const resistance = prior.length ? Math.max(...prior.map(bar => bar.high)) : NaN;
    const support = prior.length ? Math.min(...prior.map(bar => bar.low)) : NaN;
    const tolerance = last.close * 0.0015;
    const bullRetest = Number.isFinite(resistance) &&
      breakout.close > resistance && last.low <= resistance + tolerance &&
      last.close > resistance && last.close > last.open;
    const bearRetest = Number.isFinite(support) &&
      breakout.close < support && last.high >= support - tolerance &&
      last.close < support && last.close < last.open;

    const oiBullish = oi.pcr >= 1.05 && oi.putDelta > oi.callDelta;
    const oiBearish = oi.pcr <= 0.95 && oi.callDelta > oi.putDelta;
    const side = bullishTrend && bullRetest && oiBullish && hw.confirmedSide === "BULLISH"
      ? "BULLISH"
      : bearishTrend && bearRetest && oiBearish && hw.confirmedSide === "BEARISH"
        ? "BEARISH" : null;

    if (!side) {
      if (!bullishTrend && !bearishTrend) add("Trend / momentum confirmations conflict");
      if (!bullRetest && !bearRetest) add("Breakout + retest + confirmation candle not found");
      if (!oiBullish && !oiBearish) add("Option-chain OI does not confirm direction");
      if (side === null && hw.confirmedSide !== "BULLISH" && hw.confirmedSide !== "BEARISH") add("Heavyweight direction is neutral");
      return { action: "WAIT", side: null, reasons, entry: null, target: null, stopLoss: null };
    }

    const entry = last.close;
    const recent = bars.slice(-3);
    const stopLoss = side === "BULLISH"
      ? Math.min(...recent.map(bar => bar.low))
      : Math.max(...recent.map(bar => bar.high));
    const risk = Math.abs(entry - stopLoss);
    if (!Number.isFinite(risk) || risk <= 0 || risk / entry > 0.01) {
      return { action: "WAIT", side: null, reasons: ["Risk distance is invalid or exceeds 1%"], entry: null, target: null, stopLoss: null };
    }
    const target = side === "BULLISH" ? entry + risk * 1.5 : entry - risk * 1.5;
    return { action: "PAPER_CANDIDATE", side, reasons: [], entry, target, stopLoss };
  }

  // Select a liquid, near-the-money option contract only when executable quote data exists.
  function selectOptionContract(rows, side, spot, options = {}) {
    if (!Array.isArray(rows) || !["BULLISH", "BEARISH"].includes(side) ||
        !Number.isFinite(Number(spot)) || Number(spot) <= 0) {
      return { available: false, reason: "Option selection inputs are invalid" };
    }
    const maxSpreadPct = Number.isFinite(options.maxSpreadPct) ? options.maxSpreadPct : 3;
    const maxStrikeDistancePct = Number.isFinite(options.maxStrikeDistancePct) ? options.maxStrikeDistancePct : 1.25;
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
    }).format(new Date(now));
    const candidates = [];
    let missingLotSize = false;
    for (const row of rows) {
      // Expiry-day contracts use exactly the same quote and liquidity rules as any other day.
      const expiryDate = typeof row?.expiry === "string" ? row.expiry.slice(0, 10) : "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(expiryDate) || expiryDate < today) continue;
      const strike = Number(row?.strikePrice);
      const leg = side === "BULLISH" ? row?.call : row?.put;
      const ltp = Number(leg?.ltp), bid = Number(leg?.bidPrice), ask = Number(leg?.askPrice);
      const volume = Number(leg?.volume), oi = Number(leg?.oi);
      const bidQty = Number(leg?.bidQty), askQty = Number(leg?.askQty);
      const instrumentKey = leg?.instrumentKey;
      const lotSize = Number(leg?.lotSize);
      if (!instrumentKey || !Number.isFinite(strike) || strike <= 0 ||
          ![ltp,bid,ask,volume,oi,bidQty,askQty].every(Number.isFinite) ||
          ltp <= 0 || bid <= 0 || ask < bid || volume <= 0 || oi <= 0 ||
          bidQty <= 0 || askQty <= 0) continue;
      const spreadPct = ((ask - bid) / ((ask + bid) / 2)) * 100;
      const strikeDistancePct = Math.abs(strike - Number(spot)) / Number(spot) * 100;
      if (!Number.isFinite(spreadPct) || spreadPct > maxSpreadPct ||
          strikeDistancePct > maxStrikeDistancePct) continue;
      if (!Number.isInteger(lotSize) || lotSize <= 0) {
        missingLotSize = true;
        continue;
      }
      const rawDelta = leg.delta == null ? NaN : Number(leg.delta);
      const deltaAbs = Number.isFinite(rawDelta) ? Math.abs(rawDelta) : null;
      const theta = leg.theta == null ? NaN : Number(leg.theta);
      const iv = leg.iv == null ? NaN : Number(leg.iv);
      // Prefer an approximately ATM option (|delta| near 0.50). When Greeks
      // are missing, retain a quote/liquidity-only score and disclose the gap.
      const deltaPenalty = deltaAbs == null ? 0.12 : Math.abs(deltaAbs - 0.5) * 0.8;
      const thetaPct = Number.isFinite(theta) ? Math.abs(theta) / ltp * 100 : null;
      const thetaPenalty = thetaPct == null ? 0.08 : Math.min(thetaPct, 20) * 0.025;
      const expiryDays = Math.max(0, Math.round((Date.parse(expiryDate + "T00:00:00+05:30") -
        Date.parse(today + "T00:00:00+05:30")) / 86400000));
      const score = strikeDistancePct * 10 + spreadPct * 2 +
        deltaPenalty + thetaPenalty - Math.log10(volume + 1) * 0.15;
      candidates.push({ instrumentKey, strikePrice: strike,
        optionType: side === "BULLISH" ? "CE" : "PE",
        lotSize,
        ltp, bidPrice: bid, askPrice: ask, bidQty, askQty, volume, oi,
        previousOi: Number(leg.previousOi) || 0, spreadPct, strikeDistancePct, score,
        expiry: expiryDate, expiryDays, delta: Number.isFinite(rawDelta) ? rawDelta : null,
        theta: Number.isFinite(theta) ? theta : null,
        gamma: leg.gamma != null && Number.isFinite(Number(leg.gamma)) ? Number(leg.gamma) : null,
        vega: leg.vega != null && Number.isFinite(Number(leg.vega)) ? Number(leg.vega) : null,
        iv: Number.isFinite(iv) ? iv : null,
        greeksReceivedAt: typeof row.greeksReceivedAt === "string" ? row.greeksReceivedAt : null,
        greeksSpot: Number.isFinite(Number(row.greeksSpot ?? row.underlyingSpotPrice))
          ? Number(row.greeksSpot ?? row.underlyingSpotPrice) : null,
        greeksAvailable: [leg.delta,leg.theta,leg.gamma,leg.vega,leg.iv].every(value => value != null && Number.isFinite(Number(value))),
        targetGreeksAvailable: Number.isFinite(rawDelta) &&
          leg.gamma != null && Number.isFinite(Number(leg.gamma)) &&
          typeof row.greeksReceivedAt === "string" &&
          Number.isFinite(Number(row.greeksSpot ?? row.underlyingSpotPrice)) });
    }
    candidates.sort((a,b) => a.score - b.score);
    if (!candidates.length) {
      return {
        available: false,
        reason: missingLotSize
          ? "OFFICIAL_OPTION_LOT_SIZE_NOT_READY"
          : "No unexpired near-ATM option has valid bid/ask, volume and open interest"
      };
    }
    return { available: true, contract: candidates[0], candidatesChecked: candidates.length,
      expiriesCompared: [...new Set(candidates.map(item => item.expiry))] };
  }

  // Project option premium levels from the selected contract's fresh delta/gamma
  // and the same completed-candle underlying structure used by the signal.
  // Theta/vega are intentionally not guessed: their time/volatility horizon is
  // not part of the documented chain snapshot contract used by this app.
  function projectOptionPremiumLevels(input = {}) {
    const side = String(input.side || "").toUpperCase();
    const entryPremium = Number(input.entryPremium);
    const spot = Number(input.spot);
    const targetSpot = Number(input.targetSpot);
    const stopSpot = Number(input.stopSpot);
    const delta = Number(input.delta);
    const gamma = Number(input.gamma);
    const greeksSpot = Number(input.greeksSpot);
    const greeksAt = Date.parse(input.greeksReceivedAt || "");
    const now = Number.isFinite(input.now) ? input.now : Date.now();
    const maxGreekAgeMs = Number.isFinite(input.maxGreekAgeMs) ? input.maxGreekAgeMs : 120000;
    const maxSpotGapPct = Number.isFinite(input.maxSpotGapPct) ? input.maxSpotGapPct : 0.25;

    if (!["BULLISH", "BEARISH"].includes(side) ||
        ![entryPremium, spot, targetSpot, stopSpot, delta, gamma, greeksSpot].every(Number.isFinite) ||
        entryPremium <= 0 || spot <= 0 || targetSpot <= 0 || stopSpot <= 0 || greeksSpot <= 0) {
      return { available: false, reason: "OPTION_TARGET_PROJECTION_INPUT_INVALID" };
    }
    if (!Number.isFinite(greeksAt) || greeksAt > now + 30000 ||
        now - greeksAt < -30000 || now - greeksAt > maxGreekAgeMs) {
      return { available: false, reason: "OPTION_GREEKS_STALE_OR_UNVERIFIED" };
    }
    if (Math.abs(greeksSpot - spot) / spot * 100 > maxSpotGapPct) {
      return { available: false, reason: "OPTION_GREEKS_SPOT_REFERENCE_STALE" };
    }
    if (Math.abs(delta) < 0.30 || Math.abs(delta) > 0.70 ||
        (side === "BULLISH" ? delta <= 0 : delta >= 0) ||
        gamma < 0) {
      return { available: false, reason: "OPTION_GREEKS_DIRECTION_OR_RANGE_INVALID" };
    }

    const targetMove = targetSpot - spot;
    const stopMove = stopSpot - spot;
    if ((side === "BULLISH" && !(targetMove > 0 && stopMove < 0)) ||
        (side === "BEARISH" && !(targetMove < 0 && stopMove > 0))) {
      return { available: false, reason: "OPTION_UNDERLYING_TARGET_OR_STOP_DIRECTION_INVALID" };
    }

    // Second-order Taylor estimate: premium change ≈ delta·dS + ½·gamma·dS².
    // The fresh executable ASK is the premium reference at entry.
    const project = move => entryPremium + delta * move + 0.5 * gamma * move * move;
    const projectedTarget = project(targetMove);
    const projectedStop = project(stopMove);
    if (![projectedTarget, projectedStop].every(Number.isFinite) ||
        projectedTarget <= entryPremium || projectedStop <= 0 || projectedStop >= entryPremium) {
      return { available: false, reason: "OPTION_GREEK_PROJECTION_NOT_ACTIONABLE" };
    }

    // Keep the existing 20% premium loss as an emergency ceiling. A closer
    // structurally projected stop may tighten it; the projection never widens it.
    const emergencyStop = entryPremium * 0.80;
    const stopLossPremium = Math.max(emergencyStop, projectedStop);
    const targetPremium = Math.round(projectedTarget * 100) / 100;
    const safeStop = Math.round(stopLossPremium * 100) / 100;
    const premiumRisk = entryPremium - safeStop;
    const premiumReward = targetPremium - entryPremium;
    const rewardRisk = premiumRisk > 0 ? premiumReward / premiumRisk : NaN;
    if (![targetPremium, safeStop, rewardRisk].every(Number.isFinite) ||
        safeStop <= 0 || safeStop >= entryPremium || targetPremium <= entryPremium ||
        rewardRisk < 1.5) {
      return { available: false, reason: "OPTION_PREMIUM_REWARD_RISK_BELOW_1_5" };
    }
    return {
      available: true,
      targetPremium,
      stopLossPremium: safeStop,
      projectedTargetPremium: targetPremium,
      projectedStopPremium: Math.round(projectedStop * 100) / 100,
      rewardRisk: Number(rewardRisk.toFixed(2)),
      greeksReceivedAt: new Date(greeksAt).toISOString(),
      greeksSpot,
      spotReference: spot,
      targetSpot,
      stopSpot,
      method: "DELTA_GAMMA_UNDERLYING_STRUCTURE"
    };
  }

  function calculateOptionLotPnl(entryPremium, exitPremium, lotSize, lots = 1) {
    const entry = Number(entryPremium);
    const exit = Number(exitPremium);
    const lot = Number(lotSize);
    const count = Number(lots);
    if (![entry, exit, lot, count].every(Number.isFinite) ||
        entry <= 0 || exit <= 0 || !Number.isInteger(lot) || lot <= 0 ||
        !Number.isInteger(count) || count <= 0) {
      return { available: false, reason: "OFFICIAL_LOT_PNL_INPUT_INVALID" };
    }
    const quantity = lot * count;
    const entryValue = entry * quantity;
    const exitValue = exit * quantity;
    const grossPnl = (exit - entry) * quantity;
    if (![quantity, entryValue, exitValue, grossPnl].every(Number.isFinite) ||
        !Number.isSafeInteger(quantity)) {
      return { available: false, reason: "OPTION_LOT_PNL_OUT_OF_RANGE" };
    }
    return {
      available: true, lotSize: lot, lots: count, quantity,
      entryPremium: entry, exitPremium: exit,
      entryValue, exitValue, grossPnl,
      chargesIncluded: false
    };
  }

  function evaluateOptionPremiumExit(position, premium, options = {}) {
    const entry = Number(position?.entryPremium);
    const target = Number(position?.targetPremium);
    const stopLoss = Number(position?.stopLossPremium);
    const ltp = Number(premium);
    if (!position || ![entry,target,stopLoss,ltp].every(Number.isFinite) ||
        entry <= 0 || target <= 0 || stopLoss <= 0 || ltp <= 0) {
      return { action: "HOLD", reason: null, detail: "Option premium quote is invalid" };
    }
    if (ltp <= stopLoss) return { action: "EXIT", reason: "STOP_LOSS", exitPremium: ltp };
    if (ltp >= target) return { action: "EXIT", reason: "TARGET", exitPremium: ltp };
    if (options.underlyingReversal === true) {
      return { action: "EXIT", reason: "EARLY_EXIT", exitPremium: ltp };
    }
    return { action: "HOLD", reason: null, exitPremium: ltp };
  }

  return { ema, rsi, macd, adx, evaluateLiveSetup, evaluatePaperExit, evaluateOptionPremiumExit, projectOptionPremiumLevels, calculateOptionLotPnl, selectOptionContract, heavyweightConfirmation, evaluateIntradayRelativeVolume };
});
