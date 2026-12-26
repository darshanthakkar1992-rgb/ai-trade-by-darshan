"use strict";

(function (root) {
  const INDEXES = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"];
  const STORAGE_KEY = "ai-trade-by-darshan-multi-index-paper-v1";
  const QUOTE_MAX_AGE_MS = 15000;
  const SPOT_MAX_AGE_MS = 15000;
  const REFRESH_MS = 12000;
  const apiUrl = path => typeof root.AITradeApiUrl === "function" ? root.AITradeApiUrl(path) : null;
  function liveFetchOptions(timeoutMs) {
    const abortSignal = root.AbortSignal;
    const signal = abortSignal && typeof abortSignal.timeout === "function"
      ? abortSignal.timeout(timeoutMs) : undefined;
    return signal
      ? { method: "GET", cache: "no-store", credentials: "same-origin", signal }
      : { method: "GET", cache: "no-store", credentials: "same-origin" };
  }
  const MAX_PENDING_AGE_MS = 45000;
  // Keep all six index signals visible, but reserve only one global paper slot.
  const MAX_OPEN_POSITIONS = 1;
  const PREMIUM_EMERGENCY_STOP_PCT = 20;
  const INITIAL_WALLET_BALANCE = 100000;
  const math = root.MarketMath || (typeof require === "function" ? require("./market-math.js") : null);

  const state = {
    positions: {}, history: [], lastEntryByIndex: {},
    lastSignalByRow: {}, signalAudit: []
  };
  const pending = new Map();
  let started = false;
  let allowNewEntries = false;
  let lifecycleVersion = 0;
  let timer = null;
  let quoteInFlight = false;
  let nextQuoteAttemptAt = 0;
  let lastStatus = "WAIT • NO ACTIVE PAPER POSITIONS";
  let lastQuoteAt = null;

  function istDate(value = Date.now()) {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
    }).format(new Date(value));
  }

  function finite(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function quoteTimestamp(quote) {
    const raw = quote?.timestamp;
    const value = typeof raw === "number" ? raw : Date.parse(String(raw || ""));
    return Number.isFinite(value) ? value : null;
  }

  function isFreshQuote(quote, now = Date.now(), maxAgeMs = QUOTE_MAX_AGE_MS) {
    const stamp = quoteTimestamp(quote);
    return stamp != null && now - stamp >= -30000 && now - stamp <= maxAgeMs;
  }

  function getOpenPositionDisplay(position, now = Date.now()) {
    const entryPremium = finite(position?.entryPremium);
    const lotSize = finite(position?.lotSize);
    const quoteFresh = isFreshQuote({ timestamp: position?.lastQuoteAt }, now);
    const bid = quoteFresh ? finite(position?.lastBid) : null;
    const ltp = quoteFresh ? finite(position?.lastLtp) : null;
    const grossPnl = entryPremium != null && entryPremium > 0 &&
      lotSize != null && lotSize > 0 && bid != null && bid > 0
      ? Number(((bid - entryPremium) * lotSize).toFixed(2)) : null;
    const changePercent = entryPremium != null && entryPremium > 0 && bid != null && bid > 0
      ? Number(((bid - entryPremium) / entryPremium * 100).toFixed(2)) : null;
    return {
      index: String(position?.index || "").toUpperCase(),
      entryPremium,
      lotSize,
      ltp: ltp != null && ltp > 0 ? ltp : null,
      grossPnl,
      changePercent,
      quoteFresh,
      manualExitPending: position?.pendingExitReason === "MANUAL_EXIT"
    };
  }

  function getSpotSnapshot(index) {
    try {
      return typeof root.AITradeGetIndexPrice === "function"
        ? root.AITradeGetIndexPrice(index) : null;
    } catch (_) { return null; }
  }

  function isMarketOpen() {
    try {
      return typeof root.AITradeMarketIsOpen === "function" &&
        root.AITradeMarketIsOpen() === true;
    } catch (_) { return false; }
  }

  function loadState() {
    try {
      const raw = root.localStorage?.getItem(STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      const positions = {};
      for (const position of Array.isArray(saved.positions) ? saved.positions : []) {
        if (INDEXES.includes(position?.index) &&
            typeof position.instrumentKey === "string" &&
            Number.isFinite(Number(position.entryPremium)) &&
            Number.isFinite(Number(position.targetPremium)) &&
            Number.isFinite(Number(position.stopLossPremium))) {
          positions[position.index] = position;
        }
      }
      state.positions = positions;
      state.history = Array.isArray(saved.history)
        ? saved.history.filter(item => item && INDEXES.includes(item.index) &&
          Number.isFinite(Number(item.entryPremium)) && Number.isFinite(Number(item.exitPremium)) &&
          typeof item.exitTime === "string").slice(-500) : [];
      state.lastEntryByIndex = saved.lastEntryByIndex && typeof saved.lastEntryByIndex === "object"
        ? saved.lastEntryByIndex : {};
      state.lastSignalByRow = saved.lastSignalByRow && typeof saved.lastSignalByRow === "object"
        ? saved.lastSignalByRow : {};
      state.signalAudit = Array.isArray(saved.signalAudit)
        ? saved.signalAudit.filter(item => item && typeof item.at === "string" &&
          INDEXES.includes(item.index) && typeof item.event === "string").slice(-300)
        : [];
    } catch (_) {
      state.positions = {};
      state.history = [];
      state.lastEntryByIndex = {};
      state.lastSignalByRow = {};
      state.signalAudit = [];
    }
  }

  function persist() {
    try {
      root.localStorage?.setItem(STORAGE_KEY, JSON.stringify({
        positions: Object.values(state.positions),
        history: state.history.slice(-500),
        lastEntryByIndex: state.lastEntryByIndex,
        lastSignalByRow: state.lastSignalByRow,
        signalAudit: state.signalAudit.slice(-300)
      }));
    } catch (_) {}
  }

  function candidateKey(row) {
    const contract = row?.optionAnalysis?.contract || {};
    return [row?.index, row?.interval, row?.lastCandleAt, contract.instrumentKey].join("|");
  }

  function recordSignalAudit(event, row, reason = "", now = Date.now()) {
    const contract = row?.optionAnalysis?.contract || {};
    const index = String(row?.index || "").toUpperCase();
    if (!INDEXES.includes(index)) return false;
    const interval = Number(row?.interval);
    const eventKey = [event, index, interval, row?.lastCandleAt || "",
      contract.instrumentKey || "", reason || ""].join("|");
    const rowKey = event + "|" + index + "|" + interval;
    if (state.lastSignalByRow[rowKey] === eventKey) return false;
    state.lastSignalByRow[rowKey] = eventKey;
    const strike = Number(contract.strikePrice);
    state.signalAudit.push({
      at: new Date(now).toISOString(),
      event: String(event).slice(0, 80),
      index,
      optionType: ["CE", "PE"].includes(contract.optionType)
        ? contract.optionType
        : row?.signalStatus === "BUY CE" ? "CE"
          : row?.signalStatus === "BUY PE" ? "PE" : null,
      interval: Number.isFinite(interval) ? interval : null,
      candleAt: typeof row?.lastCandleAt === "string" ? row.lastCandleAt : null,
      contract: Number.isFinite(strike)
        ? strike + " " + String(contract.optionType || "") + (contract.expiry ? " • " + contract.expiry : "")
        : "--",
      reason: String(reason || row?.optionAnalysis?.reason || "").slice(0, 180)
    });
    state.signalAudit = state.signalAudit.slice(-300);
    persist();
    root.MultiIndexScanner?.renderSignalAudit?.();
    return true;
  }

  function recordCandidateSignal(row, now = Date.now()) {
    const index = String(row?.index || "").toUpperCase();
    const key = candidateKey(row);
    if (!INDEXES.includes(index) || !key ||
        !["BUY CE", "BUY PE"].includes(row?.signalStatus) ||
        row?.optionAnalysis?.action !== "PRELIMINARY_CANDIDATE") return false;
    const event = allowNewEntries
      ? "VALIDATED • PAPER ENTRY CANDIDATE"
      : "VALIDATED • SIGNAL ONLY (ENTRY LOCKED)";
    const contract = row.optionAnalysis?.contract || {};
    return recordSignalAudit(event, row,
      row.optionAnalysis?.reason || (contract.instrumentKey ? "Fresh option candidate validated" : "Validated signal"), now);
  }

  function recordBlockedSetup(row, now = Date.now()) {
    if (!["BULLISH BIAS", "BEARISH BIAS"].includes(row?.status) ||
        !String(row?.signalStatus || "").startsWith("WAIT •")) return false;
    const reason = String(row.optionAnalysis?.reason || row.signalStatus).slice(0, 180);
    if (/VALIDATION PENDING|SCANNER COMPLETING|CHECKING/.test(reason)) return false;
    return recordSignalAudit("WAIT • SETUP BLOCKED", row, reason, now);
  }

  function expirePendingCandidates(now = Date.now()) {
    let expired = 0;
    for (const [index, item] of [...pending.entries()]) {
      if (now - item.queuedAt <= MAX_PENDING_AGE_MS) continue;
      pending.delete(index);
      recordSignalAudit("ENTRY EXPIRED • QUOTE NOT RECEIVED", item.candidate,
        "No fresh executable option quote received within " + Math.round(MAX_PENDING_AGE_MS / 1000) + " seconds", now);
      lastStatus = index + " ENTRY EXPIRED • FRESH CONTRACT QUOTE NOT RECEIVED";
      expired++;
    }
    return expired;
  }

  function buildPosition(candidate, quote, spotSnapshot, now = Date.now()) {
    const index = String(candidate?.index || "").toUpperCase();
    const analysis = candidate?.optionAnalysis;
    const contract = analysis?.contract || {};
    const plan = analysis?.underlyingPlan || {};
    const signal = candidate?.signalStatus;
    const expectedType = signal === "BUY CE" ? "CE" : signal === "BUY PE" ? "PE" : null;
    const side = expectedType === "CE" ? "BULLISH" : expectedType === "PE" ? "BEARISH" : null;
    if (!INDEXES.includes(index) || !side || analysis?.action !== "PRELIMINARY_CANDIDATE" ||
        analysis?.side !== side || analysis?.optionType !== expectedType ||
        contract.optionType !== expectedType ||
        !contract.instrumentKey || quote?.instrumentKey !== contract.instrumentKey ||
        quote?.index !== index || quote?.optionType !== expectedType ||
        Number(quote?.lotSize) !== Number(contract.lotSize) ||
        String(quote?.expiry || "") !== String(contract.expiry || "")) {
      return { available: false, reason: "CANDIDATE_OR_CONTRACT_IDENTITY_INVALID" };
    }

    const interval = Number(candidate.interval);
    const candleAt = Date.parse(candidate.lastCandleAt || "");
    const candleAgeLimit = Math.max(10, interval * 2) * 60000;
    if (!Number.isFinite(interval) || !Number.isFinite(candleAt) ||
        now - candleAt < -30000 || now - candleAt > candleAgeLimit) {
      return { available: false, transient: false, reason: "SIGNAL_CANDLE_TOO_OLD" };
    }

    if (!isFreshQuote(quote, now)) {
      return { available: false, transient: true, reason: "FRESH_OPTION_QUOTE_PENDING" };
    }
    const bid = finite(quote.bidPrice), ask = finite(quote.askPrice);
    const bidQty = finite(quote.bidQty), askQty = finite(quote.askQty);
    const volume = finite(quote.volume), oi = finite(quote.oi);
    const ltp = finite(quote.lastPrice);
    const lotSize = Number(contract.lotSize);
    if (![bid, ask, bidQty, askQty, volume, oi, ltp].every(Number.isFinite) ||
        bid <= 0 || ask < bid || ask <= 0 || bidQty <= 0 || askQty <= 0 ||
        volume <= 0 || oi <= 0 || ltp <= 0 ||
        !Number.isInteger(lotSize) || lotSize <= 0) {
      return { available: false, transient: true, reason: "LIVE_OPTION_DEPTH_OR_LOT_SIZE_NOT_READY" };
    }
    const spreadPct = ((ask - bid) / ((ask + bid) / 2)) * 100;
    if (!Number.isFinite(spreadPct) || spreadPct > 3) {
      return { available: false, transient: false, reason: "LIVE_OPTION_SPREAD_EXCEEDS_3_PERCENT" };
    }

    const spot = finite(spotSnapshot?.price);
    const spotAt = finite(spotSnapshot?.receivedAt);
    if (spot == null || spot <= 0 || spotAt == null ||
        now - spotAt < -30000 || now - spotAt > SPOT_MAX_AGE_MS) {
      return { available: false, transient: true, reason: "FRESH_UNDERLYING_QUOTE_PENDING" };
    }
    const underlyingEntry = finite(plan.entry);
    const underlyingStopLoss = finite(plan.stopLoss);
    const underlyingTarget = finite(plan.target);
    const riskPct = finite(plan.riskPct);
    const rewardRisk = finite(plan.rewardRisk);
    if (![underlyingEntry, underlyingStopLoss, underlyingTarget, riskPct, rewardRisk].every(Number.isFinite) ||
        riskPct <= 0 || riskPct > 1 || rewardRisk < 1.5 ||
        (side === "BULLISH"
          ? !(underlyingStopLoss < underlyingEntry && underlyingTarget > underlyingEntry)
          : !(underlyingStopLoss > underlyingEntry && underlyingTarget < underlyingEntry))) {
      return { available: false, transient: false, reason: "UNDERLYING_RISK_PLAN_INVALID" };
    }
    const spotGapPct = Math.abs(underlyingEntry - spot) / spot * 100;
    if (!Number.isFinite(spotGapPct) || spotGapPct > 0.5) {
      return { available: false, transient: false, reason: "LIVE_SPOT_MOVED_MORE_THAN_0_5_PERCENT" };
    }

    const entryPremium = ask;
    const projection = math?.projectOptionPremiumLevels?.({
      side,
      entryPremium,
      spot,
      targetSpot: underlyingTarget,
      stopSpot: underlyingStopLoss,
      delta: contract.delta,
      gamma: contract.gamma,
      greeksSpot: contract.greeksSpot,
      greeksReceivedAt: contract.greeksReceivedAt,
      now,
      maxGreekAgeMs: 120000,
      maxSpotGapPct: 0.25
    });
    if (!projection?.available) {
      const reason = projection?.reason || "OPTION_TARGET_PROJECTION_NOT_READY";
      const transient = [
        "OPTION_GREEKS_STALE_OR_UNVERIFIED",
        "OPTION_GREEKS_SPOT_REFERENCE_STALE"
      ].includes(reason);
      return { available: false, transient, reason };
    }
    const targetPremium = projection.targetPremium;
    const stopLossPremium = Math.max(
      entryPremium * (1 - PREMIUM_EMERGENCY_STOP_PCT / 100),
      projection.stopLossPremium
    );
    const premiumRisk = entryPremium - stopLossPremium;
    const premiumRewardRisk = premiumRisk > 0
      ? (targetPremium - entryPremium) / premiumRisk : NaN;
    if (![targetPremium, stopLossPremium, premiumRewardRisk].every(Number.isFinite) ||
        stopLossPremium <= 0 || stopLossPremium >= entryPremium ||
        targetPremium <= entryPremium || premiumRewardRisk < 1.5) {
      return { available: false, reason: "OPTION_PREMIUM_REWARD_RISK_BELOW_1_5" };
    }
    return {
      available: true,
      position: {
        index, interval, side, optionType: expectedType,
        instrumentKey: contract.instrumentKey,
        symbol: quote.symbol || contract.symbol || (index + " " + contract.strikePrice + " " + expectedType),
        strikePrice: Number(contract.strikePrice),
        expiry: String(contract.expiry || quote.expiry || ""),
        lotSize,
        entryTime: new Date(now).toISOString(),
        sessionDate: istDate(now),
        signalCandleAt: candidate.lastCandleAt,
        candidateKey: candidateKey(candidate),
        entryPremium, targetPremium, stopLossPremium,
        premiumRewardRisk: Number(premiumRewardRisk.toFixed(2)),
        targetMethod: projection.method,
        targetGreeksReceivedAt: projection.greeksReceivedAt,
        targetGreeksSpot: projection.greeksSpot,
        targetReferenceSpot: projection.spotReference,
        targetUnderlyingLevel: projection.targetSpot,
        stopUnderlyingLevel: projection.stopSpot,
        lastBid: bid, lastBidQty: bidQty, lastAsk: ask, lastLtp: ltp,
        lastQuoteAt: quote.timestamp,
        quoteStatus: "LIVE BID • ASK VERIFIED",
        underlyingEntry, underlyingStopLoss, underlyingTarget,
        underlyingRiskPct: riskPct, underlyingRewardRisk: rewardRisk,
        adverseBars: 0,
        lastUnderlyingCandleAt: candidate.fiveMinuteCandleAt || null,
        pendingExitReason: null,
        status: "PAPER MONITORING"
      }
    };
  }

  function aggregateCompleted15mBars(bars, now) {
    const groups = new Map();
    for (const bar of bars) {
      const stamp = Date.parse(bar?.timestamp || "");
      if (!Number.isFinite(stamp) || stamp + 300000 > now) continue;
      const local = new Date(stamp + 330 * 60000);
      const day = local.getUTCFullYear() + "-" + String(local.getUTCMonth()+1).padStart(2,"0") + "-" + String(local.getUTCDate()).padStart(2,"0");
      const minute = local.getUTCHours()*60 + local.getUTCMinutes();
      if (minute < 555 || minute >= 945) continue;
      const bucket = Math.floor((minute-555)/15), key = day+":"+bucket;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({...bar,_stamp:stamp});
    }
    const out=[];
    for(const group of groups.values()){
      group.sort((a,b)=>a._stamp-b._stamp);
      if(group.length!==3 || group[1]._stamp-group[0]._stamp!==300000 ||
        group[2]._stamp-group[1]._stamp!==300000 || group[2]._stamp+300000>now) continue;
      out.push({timestamp:group[0].timestamp,endTimestamp:group[2].timestamp,
        open:Number(group[0].open),high:Math.max(...group.map(x=>Number(x.high))),
        low:Math.min(...group.map(x=>Number(x.low))),close:Number(group[2].close),
        _lastFiveMinuteStamp:group[2]._stamp});
    }
    return out.sort((a,b)=>Date.parse(a.timestamp)-Date.parse(b.timestamp));
  }

  function detectConfirmedRsiDivergence(bars, enteredAt = 0) {
    if(!Array.isArray(bars)||bars.length<20)return null;
    const closes=bars.map(x=>Number(x.close));
    const rsis=closes.map((_,i)=>i<14?null:math?.rsi?.(closes.slice(0,i+1),14)??null);
    const highs=[],lows=[];
    for(let i=2;i<bars.length-2;i++){
      const h=Number(bars[i].high),l=Number(bars[i].low),r=rsis[i];
      if(!Number.isFinite(r))continue;
      if([i-2,i-1,i+1,i+2].every(j=>h>Number(bars[j].high)))highs.push({price:h,rsi:r,index:i});
      if([i-2,i-1,i+1,i+2].every(j=>l<Number(bars[j].low)))lows.push({price:l,rsi:r,index:i});
    }
    const hh=highs.slice(-2),ll=lows.slice(-2);
    if(hh.length===2&&hh[1].price>hh[0].price&&hh[1].rsi<=hh[0].rsi-2)return{type:"BEARISH",first:hh[0],second:hh[1]};
    if(ll.length===2&&ll[1].price<ll[0].price&&ll[1].rsi>=ll[0].rsi+2)return{type:"BULLISH",first:ll[0],second:ll[1]};
    return null;
  }

  function updateUnderlyingState(position, fiveMinuteRow, now = Date.now(), futuresData = null) {
    const bars = Array.isArray(fiveMinuteRow?.candles) ? fiveMinuteRow.candles : [];
    const completed = bars.map(bar => ({
      ...bar,
      _stamp: Date.parse(bar?.timestamp || "")
    })).filter(bar =>
      Number.isFinite(bar._stamp) && bar._stamp + 5 * 60000 <= now &&
      [bar.open, bar.high, bar.low, bar.close].every(value => Number.isFinite(Number(value)) && Number(value) > 0) &&
      Number(bar.high) >= Math.max(Number(bar.open), Number(bar.close)) &&
      Number(bar.low) <= Math.min(Number(bar.open), Number(bar.close)) &&
      Number(bar.high) >= Number(bar.low)
    ).sort((a, b) => a._stamp - b._stamp);
    if (!completed.length) return false;

    const priorStamp = Date.parse(position.lastUnderlyingCandleAt || "");
    const entryStamp = Date.parse(position.entryTime || "");
    const lastSeen = Number.isFinite(priorStamp) ? priorStamp : -Infinity;
    const enteredAt = Number.isFinite(entryStamp) ? entryStamp : 0;
    // Evaluate only candles that started at or after entry. A five-minute
    // candle already in progress when the position opened contains pre-entry
    // highs/lows and must not trigger this position's underlying exit.
    const nextBars = completed.filter(bar =>
      bar._stamp > lastSeen && bar._stamp >= enteredAt
    );

    // Replay every newly completed five-minute bar in order. A delayed scanner
    // refresh must not skip an earlier stop, target or reversal candle.
    for (const candle of nextBars) {
      const historyThroughCandle = completed.filter(bar => bar._stamp <= candle._stamp);
      const closes = historyThroughCandle.map(bar => Number(bar.close));
      const futuresReceivedAt = Date.parse(futuresData?.receivedAt || "");
      const futuresAge = now - futuresReceivedAt;
      const futuresFresh = String(futuresData?.status || "").startsWith("FUTURES VWAP READY") &&
        Number.isFinite(futuresReceivedAt) && futuresAge >= -30000 && futuresAge <= 120000;
      const candleVwap = futuresFresh && Array.isArray(futuresData?.vwapByCandle)
        ? futuresData.vwapByCandle.find(item =>
            Date.parse(item?.timestamp || "") === candle._stamp &&
            Number.isFinite(Number(item?.vwap)) && Number(item.vwap) > 0
          )
        : null;
      const fifteenBars=aggregateCompleted15mBars(historyThroughCandle,now);
      const last15=fifteenBars[fifteenBars.length-1];
      const completed15=last15?._lastFiveMinuteStamp===candle._stamp && Date.parse(last15.timestamp)>=enteredAt;
      const closes15=fifteenBars.map(x=>x.close);
      const divergence=completed15?detectConfirmedRsiDivergence(fifteenBars,enteredAt):null;
      const ema9_15=math?.ema?.(closes15,9);
      const ema20_15=math?.ema?.(closes15,20);
      const vwap15=candleVwap?Number(candleVwap.vwap):null;
      const reversalSide=last15&&last15.close<last15.open&&Number.isFinite(ema9_15)&&last15.close<ema9_15&&
        Number.isFinite(vwap15)&&last15.close<vwap15?"BEARISH":
        last15&&last15.close>last15.open&&Number.isFinite(ema9_15)&&last15.close>ema9_15&&
        Number.isFinite(vwap15)&&last15.close>vwap15?"BULLISH":null;
      const indicators={
        e9:math?.ema?.(closes,9),e20:math?.ema?.(closes,20),
        rsi:math?.rsi?.(closes,14),macd:math?.macd?.(closes),
        ...(candleVwap?{vwap:Number(candleVwap.vwap)}:{}),
        ...(completed15&&divergence?{rsiDivergence:divergence}:{}),
        ...(completed15?{fifteenMinuteConfirmation:{
          side:reversalSide,confirmed:!!reversalSide,candle:last15,ema9:ema9_15,ema20:ema20_15
        }}:{})
      };
      const outcome = math?.evaluatePaperExit?.({
        side: position.side,
        entry: position.underlyingEntry,
        target: position.underlyingTarget,
        stopLoss: position.underlyingStopLoss,
        adverseBars: Number(position.adverseBars) || 0
      }, candle, indicators, { requireFreshVwap: true });
      position.lastUnderlyingCandleAt = candle.timestamp;
      if (outcome && Number.isFinite(Number(outcome.adverseBars))) {
        position.adverseBars = Number(outcome.adverseBars);
      }
      if (outcome?.action === "EXIT") {
        position.pendingExitReason = outcome.reason === "EARLY_EXIT"
          ? "EARLY_EXIT" : "UNDERLYING_" + outcome.reason;
        position.status = "UNDERLYING EXIT • WAITING FOR FRESH OPTION BID";
        return true;
      }
    }
    return false;
  }

  function getAccuracySummary(trades = state.history) {
    let profitableTrades = 0;
    let losingTrades = 0;
    let breakEvenTrades = 0;
    const rows = Array.isArray(trades) ? trades : [];

    for (const item of rows) {
      const entry = item?.entryPremium == null ? NaN : Number(item.entryPremium);
      const exit = item?.exitPremium == null ? NaN : Number(item.exitPremium);
      if (!Number.isFinite(entry) || entry <= 0 ||
          !Number.isFinite(exit) || exit <= 0) continue;

      // Use the recorded entry/exit premium movement so older closed trades
      // remain countable even when their grossPnl field was not saved.
      const points = exit - entry;
      if (Math.abs(points) <= 0.005) breakEvenTrades++;
      else if (points > 0) profitableTrades++;
      else losingTrades++;
    }

    const totalClosedSignals = profitableTrades + losingTrades + breakEvenTrades;
    const percent = count => totalClosedSignals
      ? Number((count / totalClosedSignals * 100).toFixed(1)) : null;
    const decisiveTrades = profitableTrades + losingTrades;
    return {
      totalClosedSignals,
      profitableTrades,
      losingTrades,
      breakEvenTrades,
      profitPercent: percent(profitableTrades),
      lossPercent: percent(losingTrades),
      breakEvenPercent: percent(breakEvenTrades),
      overallAccuracyPercent: decisiveTrades
        ? Number((profitableTrades / decisiveTrades * 100).toFixed(1)) : null
    };
  }

  function getIndexPerformanceSummary(index, trades = state.history) {
    const selectedIndex = String(index || "").trim().toUpperCase();
    if (!INDEXES.includes(selectedIndex)) return null;

    let wins = 0;
    let losses = 0;
    let breakEvenTrades = 0;
    let netPoints = 0;
    const rows = Array.isArray(trades) ? trades : [];

    for (const item of rows) {
      if (String(item?.index || "").toUpperCase() !== selectedIndex) continue;
      const entry = finite(item?.entryPremium);
      const exit = finite(item?.exitPremium);
      if (entry == null || entry <= 0 || exit == null || exit <= 0) continue;

      const recordedPoints = item?.points == null ? null : finite(item.points);
      const points = recordedPoints == null ? exit - entry : recordedPoints;
      if (!Number.isFinite(points)) continue;

      netPoints += points;
      if (points > 0.005) wins++;
      else if (points < -0.005) losses++;
      else breakEvenTrades++;
    }

    const totalClosedTrades = wins + losses + breakEvenTrades;
    const decisiveTrades = wins + losses;
    const percent = count => totalClosedTrades
      ? Number((count / totalClosedTrades * 100).toFixed(1)) : null;
    return {
      index: selectedIndex,
      totalClosedTrades,
      wins,
      losses,
      breakEvenTrades,
      profitPercent: percent(wins),
      lossPercent: percent(losses),
      overallAccuracyPercent: decisiveTrades
        ? Number((wins / decisiveTrades * 100).toFixed(1)) : null,
      netPoints: totalClosedTrades ? Number(netPoints.toFixed(2)) : null
    };
  }

  function completedStatus(item) {
    const reason = String(item?.reason || "");
    if (reason === "MANUAL_EXIT") return "MANUAL EXIT";
    if (reason === "TARGET" || reason === "UNDERLYING_TARGET") return "TARGET HIT";
    if (reason === "STOP_LOSS") return "SL HIT";
    if (reason === "MARKET_CLOSE" || reason === "UNDERLYING_MARKET_CLOSE") return "MARKET CLOSE";
    if (reason === "SESSION_RECOVERY_EXIT") return "SESSION EXIT";
    if (reason === "EARLY_EXIT" || reason === "UNDERLYING_STOP_LOSS") {
      const points = finite(item?.points);
      if (points == null || points === 0) return "EARLY EXIT";
      return points > 0 ? "EARLY EXIT • PROFIT" : "EARLY EXIT • LOSS";
    }
    return reason || "PAPER EXIT";
  }

  function closePosition(position, quote, reason, now = Date.now()) {
    const exitPremium = finite(quote?.bidPrice);
    if (exitPremium == null || exitPremium <= 0 || !isFreshQuote(quote, now) ||
        finite(quote?.bidQty) == null || Number(quote.bidQty) <= 0) return false;
    const points = exitPremium - Number(position.entryPremium);
    const pnl = math?.calculateOptionLotPnl?.(position.entryPremium, exitPremium, position.lotSize, 1);
    state.history.push({
      index: position.index, side: position.side, optionType: position.optionType,
      symbol: position.symbol, strikePrice: position.strikePrice, expiry: position.expiry,
      lotSize: position.lotSize, interval: position.interval,
      entryPremium: position.entryPremium, targetPremium: position.targetPremium,
      stopLossPremium: position.stopLossPremium, exitPremium, points,
      grossPnl: pnl?.available ? pnl.grossPnl : null,
      reason, entryTime: position.entryTime, exitTime: new Date(now).toISOString()
    });
    state.history = state.history.slice(-500);
    delete state.positions[position.index];
    persist();
    return true;
  }

  function addCell(row, value) {
    const cell = root.document.createElement("td");
    cell.textContent = value == null ? "--" : String(value);
    cell.style.padding = "7px 5px";
    cell.style.borderTop = "1px solid #294563";
    row.appendChild(cell);
    return cell;
  }

  function money(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n.toLocaleString("en-IN", {
      minimumFractionDigits: 2, maximumFractionDigits: 2
    }) : "--";
  }

  function emptyRow(body, columns, message) {
    const row = root.document.createElement("tr");
    const cell = root.document.createElement("td");
    cell.colSpan = columns;
    cell.textContent = message;
    cell.style.textAlign = "center";
    cell.style.padding = "12px";
    row.appendChild(cell);
    body.appendChild(row);
  }

  function getWalletSnapshot(now = Date.now()) {
    const positions = Object.values(state.positions);
    const realizedPnl = state.history.reduce((sum, item) =>
      sum + (item.grossPnl != null && Number.isFinite(Number(item.grossPnl)) ? Number(item.grossPnl) : 0), 0);
    const investedAmount = positions.reduce((sum, item) => {
      const cost = Number(item.entryPremium) * Number(item.lotSize);
      return sum + (Number.isFinite(cost) && cost > 0 ? cost : 0);
    }, 0);
    let unrealizedReady = true;
    const unrealizedTotal = positions.reduce((sum, item) => {
      if (!isFreshQuote({ timestamp: item.lastQuoteAt }, now)) {
        unrealizedReady = false;
        return sum;
      }
      const entry = Number(item.entryPremium);
      const bid = Number(item.lastBid);
      const lot = Number(item.lotSize);
      return sum + (Number.isFinite(entry) && Number.isFinite(bid) && Number.isFinite(lot)
        ? (bid - entry) * lot : 0);
    }, 0);
    const unrealizedPnl = unrealizedReady ? unrealizedTotal : null;
    const availableBalance = INITIAL_WALLET_BALANCE + realizedPnl - investedAmount;
    return {
      initialBalance: INITIAL_WALLET_BALANCE,
      availableBalance,
      investedAmount,
      realizedPnl,
      unrealizedPnl,
      currentBalance: unrealizedReady ? INITIAL_WALLET_BALANCE + realizedPnl + unrealizedTotal : null,
      valuationFresh: unrealizedReady
    };
  }

  function isElementVisible(node) {
    if (!node) return false;
    for (let current = node; current; current = current.parentElement) {
      if (current.hidden) return false;
      if (String(current.tagName || "").toUpperCase() === "DETAILS" && !current.open) return false;
    }
    return true;
  }

  function renderWallet() {
    const wallet = getWalletSnapshot();
    const fields = {
      paperWalletInitial: wallet.initialBalance,
      paperWalletAvailable: wallet.availableBalance,
      paperWalletInvested: wallet.investedAmount,
      paperWalletRealized: wallet.realizedPnl,
      paperWalletCurrent: wallet.currentBalance
    };
    for (const [id, value] of Object.entries(fields)) {
      const node = root.document?.getElementById(id);
      if (node && isElementVisible(node)) node.textContent = value == null ? "--" :
        (value < 0 ? "-₹" : "₹") + money(Math.abs(value));
    }
    const unrealized = root.document?.getElementById("paperWalletUnrealized");
    if (unrealized && isElementVisible(unrealized)) unrealized.textContent = wallet.unrealizedPnl == null ? "--" :
      (wallet.unrealizedPnl > 0 ? "+₹" : wallet.unrealizedPnl < 0 ? "-₹" : "₹") +
      money(Math.abs(wallet.unrealizedPnl));
  }

  function render() {
    if (!root.document) return;
    const walletFields = [
      "paperWalletInitial", "paperWalletAvailable", "paperWalletInvested",
      "paperWalletRealized", "paperWalletCurrent", "paperWalletUnrealized"
    ].map(id => root.document.getElementById(id));
    if (walletFields.some(isElementVisible)) renderWallet();

    const openCards = root.document.getElementById("multiIndexPaperOpenCards");
    const historyBody = root.document.getElementById("multiIndexPaperHistoryRows");
    const openVisible = isElementVisible(openCards);
    const historyVisible = isElementVisible(historyBody);
    // Avoid rebuilding hidden Orders content during background scanner updates.
    if (!openVisible && !historyVisible) return;

    const statusNode = root.document.getElementById("multiIndexPaperStatus");
    const openNode = root.document.getElementById("multiIndexPaperOpenCount");
    const closedNode = root.document.getElementById("multiIndexPaperClosedCount");
    const winNode = root.document.getElementById("multiIndexPaperWinRate");
    const pnlNode = root.document.getElementById("multiIndexPaperNetPnl");
    const positions = Object.values(state.positions);
    if (statusNode && isElementVisible(statusNode)) statusNode.textContent = lastStatus;
    if (openNode && isElementVisible(openNode)) openNode.textContent = String(positions.length);
    const accuracy = getAccuracySummary();
    if (closedNode && isElementVisible(closedNode)) {
      closedNode.textContent = String(accuracy.totalClosedSignals);
    }
    if (winNode && isElementVisible(winNode)) {
      winNode.textContent = accuracy.overallAccuracyPercent == null
        ? "--" : accuracy.overallAccuracyPercent.toFixed(1) + "%";
    }
    const totalPnl = state.history.reduce((sum, item) =>
      sum + (Number.isFinite(Number(item.grossPnl)) ? Number(item.grossPnl) : 0), 0);
    if (pnlNode) {
      const pnlCard = pnlNode.parentElement;
      if (pnlCard) {
        pnlCard.classList.remove("six-index-pnl-profit", "six-index-pnl-loss", "six-index-pnl-neutral");
        pnlCard.classList.add(totalPnl > 0.005 ? "six-index-pnl-profit"
          : totalPnl < -0.005 ? "six-index-pnl-loss" : "six-index-pnl-neutral");
      }
    }
    if (pnlNode && isElementVisible(pnlNode)) pnlNode.textContent = state.history.length
      ? (totalPnl > 0 ? "+" : "") + money(totalPnl) : "--";

    if (openCards && openVisible) {
      openCards.replaceChildren();
      for (const item of positions.sort((a, b) => INDEXES.indexOf(a.index) - INDEXES.indexOf(b.index))) {
        const display = getOpenPositionDisplay(item);
        const card = root.document.createElement("article");
        card.className = "paper-open-position-card";
        card.dataset.index = item.index;

        const heading = root.document.createElement("div");
        heading.className = "paper-open-position-heading";
        const contract = root.document.createElement("strong");
        contract.className = "paper-open-position-contract";
        const expiry = String(item.expiry || "");
        const expiryLabel = /^\d{4}-\d{2}-\d{2}$/.test(expiry)
          ? new Date(expiry + "T00:00:00Z").toLocaleDateString("en-GB", {
            day: "2-digit", month: "short", year: "2-digit", timeZone: "UTC"
          })
          : "";
        contract.textContent = item.symbol || [
          item.index, expiryLabel, item.strikePrice, item.optionType
        ].filter(Boolean).join(" ");
        const pnl = root.document.createElement("strong");
        pnl.className = "paper-open-position-pnl";
        const pnlValue = display.grossPnl;
        pnl.dataset.direction = pnlValue == null ? "unknown"
          : pnlValue > 0.005 ? "positive" : pnlValue < -0.005 ? "negative" : "flat";
        pnl.textContent = pnlValue == null ? "--"
          : (pnlValue > 0.005 ? "+₹" : pnlValue < -0.005 ? "-₹" : "₹") + money(Math.abs(pnlValue));
        heading.append(contract, pnl);

        const detail = root.document.createElement("div");
        detail.className = "paper-open-position-details";
        const average = root.document.createElement("span");
        average.textContent = "1 Lot • Avg. " + (display.entryPremium == null ? "--" : "₹" + money(display.entryPremium));
        const ltp = root.document.createElement("span");
        const percent = display.changePercent == null ? "--"
          : (display.changePercent > 0 ? "+" : "") + display.changePercent.toFixed(2) + "%";
        ltp.textContent = "LTP " + (display.ltp == null ? "--" : "₹" + money(display.ltp)) +
          " (" + percent + ")";
        ltp.className = display.changePercent == null ? "is-unavailable"
          : display.changePercent > 0.005 ? "is-positive"
            : display.changePercent < -0.005 ? "is-negative" : "is-flat";
        detail.append(average, ltp);

        const footer = root.document.createElement("div");
        footer.className = "paper-open-position-footer";
        const badges = root.document.createElement("div");
        badges.className = "paper-open-position-badges";
        const side = root.document.createElement("span");
        side.className = "paper-open-position-side";
        side.textContent = "BUY";
        const paper = root.document.createElement("span");
        paper.className = "paper-open-position-paper-tag";
        paper.textContent = "PAPER";
        const lot = root.document.createElement("span");
        lot.className = "paper-open-position-lot-size";
        lot.textContent = "(1 Lot = " + (display.lotSize == null ? "--" : String(display.lotSize)) + ")";
        badges.append(side, paper, lot);

        const exit = root.document.createElement("button");
        exit.type = "button";
        exit.className = "paper-open-position-exit";
        exit.textContent = display.manualExitPending ? "EXIT REQUESTED" : "EXIT PAPER AT MARKET";
        exit.disabled = !started || display.manualExitPending;
        exit.title = !started
          ? "Switch to LIVE mode to request a paper exit"
          : display.manualExitPending
            ? "Waiting for a fresh executable bid to close this paper position"
            : "Close this paper position using a fresh executable option bid; no broker order is sent";
        exit.addEventListener("click", () => { requestManualExit(item.index); });
        footer.append(badges, exit);

        card.append(heading, detail, footer);
        openCards.appendChild(card);
      }
    }
    if (historyBody && historyVisible) {
      historyBody.replaceChildren();
      if (!state.history.length) emptyRow(historyBody, 6, "No completed multi-index paper trades yet.");
      for (const item of [...state.history].reverse().slice(0, 20)) {
        const row = root.document.createElement("tr");
        addCell(row, item.index + " • " + item.optionType);
        addCell(row, item.symbol || item.strikePrice);
        addCell(row, money(item.entryPremium) + " → " + money(item.exitPremium));
        const statusCell = addCell(row, completedStatus(item));
        const statusPoints = finite(item?.points);
        statusCell.classList.add(statusPoints == null || statusPoints === 0
          ? "orders-status-neutral"
          : statusPoints > 0 ? "orders-status-profit" : "orders-status-loss");
        addCell(row, (Number(item.points) > 0 ? "+" : "") + Number(item.points).toFixed(2));
        addCell(row, item.grossPnl == null ? "--" :
          (Number(item.grossPnl) > 0 ? "+" : "") + money(item.grossPnl));
        historyBody.appendChild(row);
      }
    }
  }

  function importLegacy(position) {
    if (!position || Object.keys(state.positions).length >= MAX_OPEN_POSITIONS ||
        !["CE", "PE"].includes(String(position.optionType || "").toUpperCase()) ||
        !position.instrumentKey) return false;
    const entryPremium = finite(position.entryPremium ?? position.entry);
    const targetPremium = finite(position.targetPremium);
    const stopLossPremium = finite(position.stopLossPremium);
    const lotSize = Number(position.lotSize);
    if (![entryPremium, targetPremium, stopLossPremium].every(Number.isFinite) ||
        entryPremium <= 0 || targetPremium <= 0 || stopLossPremium <= 0 ||
        !Number.isInteger(lotSize) || lotSize <= 0) return false;
    const index = INDEXES.includes(position.index) ? position.index : "NIFTY";
    state.positions[index] = {
      ...position, index,
      side: position.side === "BEARISH" ? "BEARISH" : "BULLISH",
      optionType: String(position.optionType).toUpperCase(),
      entryPremium, targetPremium, stopLossPremium, lotSize,
      sessionDate: istDate(position.entryTime || Date.now()),
      status: "RECOVERED • WAITING FOR FRESH OPTION BID",
      pendingExitReason: null
    };
    persist();
    render();
    return true;
  }

  const marketStatusCache = {};

  function exchangeForIndex(index) {
    return ["SENSEX", "BANKEX"].includes(String(index).toUpperCase()) ? "BSE" : "NSE";
  }

  async function getExchangeMarketStatus(exchange, now = Date.now()) {
    const supplied = root.AITradeGetExchangeMarketStatus?.(exchange);
    if (supplied && supplied.exchange === exchange && typeof supplied.open === "boolean" &&
        Number.isFinite(Number(supplied.receivedAt)) &&
        now - Number(supplied.receivedAt) >= -30000 &&
        now - Number(supplied.receivedAt) <= 90000) {
      marketStatusCache[exchange] = supplied;
      return supplied;
    }
    const cached = marketStatusCache[exchange];
    if (cached && typeof cached.open === "boolean" &&
        now - Number(cached.receivedAt) >= -30000 &&
        now - Number(cached.receivedAt) <= 90000) return cached;

    try {
      const endpoint = apiUrl("/api/market-status?exchange=" + encodeURIComponent(exchange));
      if (!endpoint) throw new Error("CLOUDFLARE_WORKER_API_URL_UNAVAILABLE");
      const response = await root.fetch(endpoint, liveFetchOptions(12000));
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload?.ok !== true || payload.provider !== "UPSTOX" ||
          payload.exchange !== exchange || typeof payload.open !== "boolean" ||
          !["NORMAL_OPEN", "NORMAL_CLOSE", "PRE_OPEN_START", "PRE_OPEN_END",
            "CLOSING_START", "CLOSING_END"].includes(payload.marketStatus)) {
        throw new Error(payload?.error || exchange + "_MARKET_STATUS_NOT_VERIFIED");
      }
      const result = {
        exchange, open: payload.open, marketStatus: payload.marketStatus,
        receivedAt: Date.now()
      };
      marketStatusCache[exchange] = result;
      return result;
    } catch (error) {
      const failed = {
        exchange, open: false, marketStatus: "UNKNOWN",
        receivedAt: now, error: String(error?.message || error).slice(0, 100)
      };
      // Cache an unverified status briefly and fail closed instead of polling
      // the same unavailable exchange endpoint on every quote-monitor tick.
      marketStatusCache[exchange] = failed;
      return failed;
    }
  }

  async function refreshQuotes() {
    if (!started || quoteInFlight) return;
    const now = Date.now();
    expirePendingCandidates(now);
    if (now < nextQuoteAttemptAt) {
      lastStatus = "UPSTOX RATE LIMIT • PAPER QUOTES PAUSED";
      render();
      return;
    }
    const active = Object.values(state.positions);
    const queued = [...pending.values()];
    const requiredIndexes = [...new Set([
      ...active.map(item => item.index),
      ...queued.map(item => item.candidate.index)
    ])];
    if (!requiredIndexes.length) {
      lastStatus = "WAIT • NO ACTIVE PAPER POSITIONS";
      render();
      return;
    }

    quoteInFlight = true;
    const requestLifecycle = lifecycleVersion;
    try {
      const exchanges = [...new Set(requiredIndexes.map(exchangeForIndex))];
      const exchangeStatuses = new Map(await Promise.all(exchanges.map(async exchange =>
        [exchange, await getExchangeMarketStatus(exchange)]
      )));
      if (!started || requestLifecycle !== lifecycleVersion) return;
      const exchangeIsOpen = exchange => exchangeStatuses.get(exchange)?.open === true;
      const liveIndexes = new Set(requiredIndexes.filter(index =>
        exchangeIsOpen(exchangeForIndex(index))
      ));
      for (const position of active) {
        if (!liveIndexes.has(position.index)) {
          const market = exchangeStatuses.get(exchangeForIndex(position.index));
          position.status = market?.error
            ? "MARKET STATUS UNKNOWN • MONITOR PAUSED"
            : "MARKET CLOSED • MONITOR PAUSED";
        }
      }
      const livePending = queued.filter(item => liveIndexes.has(item.candidate.index));
      const liveActive = active.filter(item => liveIndexes.has(item.index));
      const keys = [...new Set([
        ...liveActive.map(item => item.instrumentKey),
        ...livePending.map(item => item.candidate.optionAnalysis?.contract?.instrumentKey)
      ].filter(Boolean))].slice(0, 6);
      if (!keys.length) {
        lastStatus = "MARKET CLOSED / STATUS UNKNOWN • NEW ENTRIES LOCKED";
        persist();
        return;
      }

      const query = new URLSearchParams({ instrument_keys: keys.join(",") });
      const endpoint = apiUrl("/api/index-option-quotes?" + query.toString());
      if (!endpoint) throw new Error("CLOUDFLARE_WORKER_API_URL_UNAVAILABLE");
      const response = await root.fetch(endpoint, liveFetchOptions(15000));
      if (!started || requestLifecycle !== lifecycleVersion) return;
      const payload = await response.json().catch(() => ({}));
      if (!started || requestLifecycle !== lifecycleVersion) return;
      if (!response.ok || payload?.ok !== true || payload.provider !== "UPSTOX" ||
          !payload.quotes || typeof payload.quotes !== "object") {
        if (response.status === 429 || payload?.error === "UPSTOX_RATE_LIMITED") {
          const retryAfter = Number(payload?.retryAfterSeconds) ||
            Number(response.headers.get("Retry-After")) || 30;
          nextQuoteAttemptAt = Date.now() + Math.max(5, Math.min(300, retryAfter)) * 1000;
        }
        throw new Error(payload?.error || "LIVE_OPTION_QUOTE_UNAVAILABLE");
      }
      nextQuoteAttemptAt = 0;
      const now = Date.now();
      lastQuoteAt = payload.receivedAt || new Date(now).toISOString();
      const quoteMap = payload.quotes;

      for (const [index, queuedCandidate] of [...pending.entries()]) {
        if (!liveIndexes.has(index)) continue;
        if (Object.keys(state.positions).length >= MAX_OPEN_POSITIONS) {
          pending.delete(index);
          state.lastEntryByIndex[index] = queuedCandidate.key;
          recordSignalAudit("PAPER ENTRY SKIPPED • ONE POSITION LIMIT", queuedCandidate.candidate,
            "Another paper position is already open; signal remains visible without opening a second position", now);
          continue;
        }
        const contract = queuedCandidate.candidate.optionAnalysis?.contract;
        const quote = quoteMap[contract?.instrumentKey];
        if (!quote) continue;
        const spot = getSpotSnapshot(index);
        const result = buildPosition(queuedCandidate.candidate, quote, spot, now);
        if (result.available) {
          if (!state.positions[index] &&
              state.lastEntryByIndex[index] !== queuedCandidate.key) {
            const requiredCapital = result.position.entryPremium * result.position.lotSize;
            const wallet = getWalletSnapshot();
            if (!Number.isFinite(requiredCapital) || requiredCapital <= 0 ||
                requiredCapital > wallet.availableBalance) {
              state.lastEntryByIndex[index] = queuedCandidate.key;
              pending.delete(index);
              recordSignalAudit("PAPER ENTRY REJECTED", queuedCandidate.candidate,
                "INSUFFICIENT PAPER WALLET BALANCE", now);
              lastStatus = index + " ENTRY SKIPPED • INSUFFICIENT PAPER WALLET BALANCE";
              persist();
              continue;
            }
            state.positions[index] = result.position;
            state.lastEntryByIndex[index] = queuedCandidate.key;
            queuedCandidate.status = "PAPER POSITION OPEN";
            recordSignalAudit("PAPER POSITION OPENED", queuedCandidate.candidate,
              "Fresh option ask and underlying price/risk checks passed", now);
            persist();
          }
          pending.delete(index);
        } else if (!result.transient) {
          state.lastEntryByIndex[index] = queuedCandidate.key;
          pending.delete(index);
          recordSignalAudit("PAPER ENTRY REJECTED", queuedCandidate.candidate, result.reason, now);
          lastStatus = index + " ENTRY SKIPPED • " + result.reason;
          persist();
        } else if (now - queuedCandidate.queuedAt > MAX_PENDING_AGE_MS) {
          expirePendingCandidates(now);
        }
      }

      for (const position of Object.values(state.positions)) {
        if (!liveIndexes.has(position.index)) continue;
        const quote = quoteMap[position.instrumentKey];
        if (!quote || quote.index !== position.index || !isFreshQuote(quote, now)) {
          position.status = "QUOTE STALE • MONITOR PAUSED";
          continue;
        }
        const bid = finite(quote.bidPrice);
        const bidQty = finite(quote.bidQty);
        if (bid == null || bid <= 0 || bidQty == null || bidQty <= 0) {
          position.status = "NO EXECUTABLE BID • MONITOR PAUSED";
          continue;
        }
        position.lastBid = bid;
        position.lastBidQty = bidQty;
        position.lastAsk = finite(quote.askPrice);
        position.lastLtp = finite(quote.lastPrice);
        position.lastQuoteAt = quote.timestamp;
        position.quoteStatus = "FRESH LIVE BID";
        const today = istDate(now);
        if (position.sessionDate && position.sessionDate !== today) {
          closePosition(position, quote, "SESSION_RECOVERY_EXIT", now);
          continue;
        }
        if (position.pendingExitReason) {
          const reason = position.pendingExitReason;
          if (closePosition(position, quote, reason, now)) continue;
        }
        const outcome = math?.evaluateOptionPremiumExit?.(position, bid);
        if (outcome?.action === "EXIT") {
          closePosition(position, quote, outcome.reason, now);
          continue;
        }
        position.status = "PAPER MONITORING • LIVE BID";
      }
      lastStatus = "LIVE OPTION QUOTES • " + Object.keys(state.positions).length +
        "/6 ACTIVE • " + new Date(now).toLocaleTimeString();
      persist();
    } catch (error) {
      lastStatus = "OPTION QUOTE CHECK FAILED • " + String(error?.message || error).slice(0, 90);
      for (const position of Object.values(state.positions)) {
        position.status = "QUOTE CHECK FAILED • MONITOR PAUSED";
      }
    } finally {
      quoteInFlight = false;
      render();
    }
  }

  function requestManualExit(index) {
    const selectedIndex = String(index || "").trim().toUpperCase();
    const position = state.positions[selectedIndex];
    if (!position || !started || position.pendingExitReason) return false;
    position.pendingExitReason = "MANUAL_EXIT";
    position.status = "PAPER EXIT REQUESTED • WAITING FOR FRESH BID";
    lastStatus = "PAPER EXIT REQUESTED • " + selectedIndex;
    persist();
    render();
    refreshQuotes();
    return true;
  }

  function onScanProgress(rows, meta = {}) {
    if (!started || meta.historical === true || !Array.isArray(rows)) return;
    const now = Date.now();
    // Do not consume a completed candle before the scanner has fetched the
    // futures snapshot for this scan. Otherwise an early progress callback
    // could mark the candle processed before its matching VWAP arrives.
    if (Array.isArray(meta.futuresByIndex)) {
      for (const position of Object.values(state.positions)) {
        const fiveMinuteRow = rows.find(row => row?.index === position.index && Number(row.interval) === 5);
        const futuresData = meta.futuresByIndex.find(item => item?.index === position.index);
        if (fiveMinuteRow && futuresData) updateUnderlyingState(position, fiveMinuteRow, now, futuresData);
      }
    }

    for (const row of rows) {
      if (["BUY CE", "BUY PE"].includes(row?.signalStatus)) {
        // Validated candidates can be recorded as soon as they are confirmed.
        recordCandidateSignal(row, now);
      } else if (meta.complete === true) {
        // WAIT reasons can change while progressive feeds are still arriving.
        // Record only the final completed-scan blocker, not interim pending states.
        recordBlockedSetup(row, now);
      }
    }

    if (!allowNewEntries) {
      if (Object.keys(state.positions).length) refreshQuotes();
      render();
      return;
    }

    for (const row of rows) {
      if (!INDEXES.includes(row?.index) ||
          !["BUY CE", "BUY PE"].includes(row.signalStatus) ||
          row.optionAnalysis?.action !== "PRELIMINARY_CANDIDATE" ||
          state.positions[row.index]) continue;
      const key = candidateKey(row);
      if (!key || state.lastEntryByIndex[row.index] === key) continue;
      const existing = pending.get(row.index);
      if (existing?.key === key) {
        existing.candidate.fiveMinuteCandleAt =
          rows.find(item => item?.index === row.index && Number(item.interval) === 5)?.lastCandleAt ||
          existing.candidate.fiveMinuteCandleAt || null;
        continue;
      }
      // Keep the fastest eligible timeframe for this index while the fresh
      // contract quote is pending. A slower row must not replace an earlier
      // short-timeframe candidate during the same progressive scan.
      if (existing && Number(existing.candidate.interval) <= Number(row.interval)) continue;
      if (Object.keys(state.positions).length >= MAX_OPEN_POSITIONS ||
          (!existing && pending.size >= MAX_OPEN_POSITIONS)) {
        state.lastEntryByIndex[row.index] = key;
        recordSignalAudit("PAPER ENTRY SKIPPED • ONE POSITION LIMIT", row,
          "One paper position is already open or waiting for its executable quote; this signal remains visible", now);
        continue;
      }
      const candidate = {
        ...row,
        fiveMinuteCandleAt:
          rows.find(item => item?.index === row.index && Number(item.interval) === 5)?.lastCandleAt || null
      };
      pending.set(row.index, { key, candidate, queuedAt: now, status: "FRESH QUOTE REQUIRED" });
      recordSignalAudit("PAPER ENTRY QUEUED • WAITING FOR LIVE QUOTE", candidate,
        "A fresh executable bid/ask quote is required before a virtual position can open", now);
    }
    if (Object.keys(state.positions).length || pending.size) refreshQuotes();
    render();
  }

  function start(options = {}) {
    lifecycleVersion++;
    started = true;
    allowNewEntries = options?.allowNewEntries === true;
    lastStatus = allowNewEntries
      ? "LIVE PAPER MONITOR STARTING • NEW PAPER ENTRIES ENABLED"
      : "LIVE PAPER MONITOR STARTING • EXISTING POSITIONS ONLY";
    if (timer) root.clearInterval(timer);
    timer = root.setInterval(refreshQuotes, REFRESH_MS);
    refreshQuotes();
    render();
  }

  function stop() {
    lifecycleVersion++;
    started = false;
    allowNewEntries = false;
    lastStatus = "LIVE PAPER MONITOR PAUSED • DEMO MODE";
    if (timer) root.clearInterval(timer);
    timer = null;
    pending.clear();
    for (const position of Object.values(state.positions)) {
      position.status = "LIVE MONITOR PAUSED • SWITCHED TO DEMO";
    }
    render();
  }

  loadState();
  render();

  const api = Object.freeze({
    start, stop, onScanProgress, refreshQuotes, render, importLegacy, requestManualExit, getOpenPositionDisplay,
    isElementVisible,
    isEnabled: () => started,
    isEntryEnabled: () => started && allowNewEntries,
    getPosition: index => state.positions[index] ? { ...state.positions[index] } : null,
    getPositions: () => Object.values(state.positions).map(item => ({ ...item })),
    getHistory: () => state.history.map(item => ({ ...item })),
    getAccuracySummary, getIndexPerformanceSummary,
    getSignalAudit: () => state.signalAudit.map(item => ({ ...item })),
    getPendingCandidates: () => [...pending.values()].map(item => ({
      key: item.key, index: item.candidate.index,
      interval: Number(item.candidate.interval), queuedAt: item.queuedAt, status: item.status
    })),
    expirePendingCandidates,
    buildPosition, isFreshQuote, updateUnderlyingState, completedStatus, detectConfirmedRsiDivergence, aggregateCompleted15mBars,
    getWalletSnapshot, initialWalletBalance: INITIAL_WALLET_BALANCE
  });
  root.MultiIndexPaperTrading = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
