"use strict";

(function (root) {
  // A breadth snapshot must belong to the same exchange as the selected index.
  // This prevents an otherwise valid NSE/BSE payload from confirming another index.
  const INDEX_EXCHANGES = Object.freeze({
    NIFTY: "NSE",
    BANKNIFTY: "NSE",
    FINNIFTY: "NSE",
    MIDCPNIFTY: "NSE",
    SENSEX: "BSE",
    BANKEX: "BSE"
  });

  function summarizeChain(chain, now = Date.now()) {
    const receivedAt = Date.parse(chain?.receivedAt || "");
    if (!Number.isFinite(receivedAt) || receivedAt > now + 30000 || now - receivedAt > 120000) {
      return { valid: false, reason: "OPTION_CHAIN_STALE_OR_UNVERIFIED" };
    }
    const rawRows = Array.isArray(chain?.data) ? chain.data : [];
    if (rawRows.length < 5) return { valid: false, reason: "OPTION_CHAIN_TOO_SMALL" };
    // The Worker stamps each validated Upstox option-chain response. Attach
    // that snapshot time and the chain's own underlying reference to each leg,
    // so a paper target can reject stale or mismatched Greeks at entry.
    const rows = rawRows.map(row => ({
      ...row,
      greeksReceivedAt: chain.receivedAt,
      greeksSpot: Number(row?.underlyingSpotPrice)
    }));
    const expiry = String(chain.expiry || rows[0]?.expiry || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) ||
        rows.some(row => String(row.expiry || "") !== expiry)) {
      return { valid: false, reason: "OPTION_EXPIRY_MISMATCH" };
    }
    const spots = rows.map(row => Number(row.underlyingSpotPrice));
    const strikes = rows.map(row => Number(row.strikePrice));
    if (spots.some(value => !Number.isFinite(value) || value <= 0) ||
        strikes.some(value => !Number.isFinite(value) || value <= 0)) {
      return { valid: false, reason: "OPTION_CHAIN_INVALID_PRICE" };
    }
    const spot = spots[0];
    if (spots.some(value => Math.abs(value - spot) / spot > 0.002)) {
      return { valid: false, reason: "OPTION_CHAIN_SPOT_INCONSISTENT" };
    }
    const expectedSpot = Number(chain.expectedSpot);
    if (!Number.isFinite(expectedSpot) || expectedSpot <= 0 || Math.abs(spot - expectedSpot) / spot > 0.005) {
      return { valid: false, reason: "OPTION_CHAIN_SPOT_MISMATCH" };
    }
    const callOi = rows.reduce((sum, row) => sum + Math.max(0, Number(row.call?.oi) || 0), 0);
    const putOi = rows.reduce((sum, row) => sum + Math.max(0, Number(row.put?.oi) || 0), 0);
    const hasPositiveOi = value => Number.isFinite(Number(value)) && Number(value) > 0;
    const currentOiRows = rows.filter(row =>
      hasPositiveOi(row.call?.oi) && hasPositiveOi(row.put?.oi)
    );
    const previousOiRows = rows.filter(row =>
      hasPositiveOi(row.call?.previousOi) && hasPositiveOi(row.put?.previousOi)
    );
    const oiRows = rows.filter(row =>
      hasPositiveOi(row.call?.oi) && hasPositiveOi(row.call?.previousOi) &&
      hasPositiveOi(row.put?.oi) && hasPositiveOi(row.put?.previousOi)
    );
    const requiredOiRows = Math.max(3, Math.ceil(rows.length * 0.5));
    if (oiRows.length < requiredOiRows) {
      return {
        valid: false,
        reason: "CHANGE_IN_OI_DATA_NOT_READY",
        expiry,
        rowCount: rows.length,
        oiRows: oiRows.length,
        requiredOiRows,
        currentOiRows: currentOiRows.length,
        previousOiRows: previousOiRows.length,
        currentOnlyRows: Math.max(0, currentOiRows.length - oiRows.length),
        previousOnlyRows: Math.max(0, previousOiRows.length - oiRows.length)
      };
    }
    const callOiChange = oiRows.reduce((sum, row) =>
      sum + (Number(row.call.oi) - Number(row.call.previousOi)), 0);
    const putOiChange = oiRows.reduce((sum, row) =>
      sum + (Number(row.put.oi) - Number(row.put.previousOi)), 0);
    if (callOi <= 0 || putOi <= 0) return { valid: false, reason: "OPTION_OI_NOT_READY" };
    const pcr = putOi / callOi;
    if (!Number.isFinite(pcr) || pcr <= 0) return { valid: false, reason: "OPTION_PCR_NOT_READY" };
    return { valid: true, rows, expiry, spot, pcr, callOi, putOi, callOiChange, putOiChange };
  }

  function evaluate(input = {}) {
    const technical = input.technical || {};
    const side = technical.status === "BULLISH BIAS" ? "BULLISH" :
      technical.status === "BEARISH BIAS" ? "BEARISH" : null;
    if (!side) return { action: "WAIT", reason: "NO_CLEAR_TECHNICAL_DIRECTION" };
    const futures = String(input.futuresStatus || "");
    const expectedFutures = side === "BULLISH" ? "BULLISH VWAP CONFIRM" : "BEARISH VWAP CONFIRM";
    const futuresVolumeBelowAverage = futures === expectedFutures + " • VOLUME BELOW AVERAGE";
    if (futures !== expectedFutures && !futuresVolumeBelowAverage) {
      return { action: "WAIT", reason: "FUTURES_CONFIRMATION_MISSING_OR_CONFLICTING" };
    }
    const now = Date.now();
    const futuresReceivedAt = Date.parse(input.futuresReceivedAt || "");
    if (!Number.isFinite(futuresReceivedAt) ||
        futuresReceivedAt > now + 30000 || now - futuresReceivedAt > 120000) {
      return { action: "WAIT", reason: "FUTURES_CONFIRMATION_STALE_OR_UNVERIFIED" };
    }
    const breadth = input.breadth;
    const technicalIndex = String(technical.index || "").trim().toUpperCase();
    if (technicalIndex && breadth) {
      const expectedExchange = INDEX_EXCHANGES[technicalIndex];
      if (!expectedExchange || breadth.exchange !== expectedExchange ||
          String(breadth.index || "").trim().toUpperCase() !== technicalIndex) {
        return { action: "WAIT", reason: "INDEX_EXCHANGE_OR_IDENTITY_MISMATCH" };
      }
    }
    const expectedWeightedBreadth = side === "BULLISH" ? "BULLISH BREADTH CONFIRM" : "BEARISH BREADTH CONFIRM";
    const opposingWeightedBreadth = side === "BULLISH" ? "BEARISH BREADTH CONFIRM" : "BULLISH BREADTH CONFIRM";
    const neutralWeightedBreadth = "MIXED / NO BREADTH CONFIRMATION";
    const breadthReceivedAt = Date.parse(breadth?.receivedAt || "");
    const allowedBreadthSources = breadth?.exchange === "NSE"
      ? breadth?.source === "NSE_OFFICIAL_CONSTITUENT_FILE"
      : breadth?.exchange === "BSE" && breadth?.source === "BSE_OFFICIAL_CONSTITUENT_API";
    const expectedWeightSource = breadth?.exchange === "NSE"
      ? "NSE_INDICES_MONTHLY_REPORT_WEIGHTAGE"
      : "BSE_OFFICIAL_INDEX_COMPONENT_WEIGHTS";
    const weightAsOf = Date.parse(breadth?.weightAsOf || "");
    const maxWeightAgeDays = breadth?.exchange === "NSE" ? 45 : 100;
    const weightedStatusValid = [
      expectedWeightedBreadth, opposingWeightedBreadth, neutralWeightedBreadth
    ].includes(breadth?.status);
    const weightedMode = breadth?.mode === "WEIGHTED_CONSTITUENT" &&
      weightedStatusValid &&
      breadth?.weightSource === expectedWeightSource &&
      Number.isFinite(weightAsOf) && weightAsOf <= now + 86400000 &&
      now - weightAsOf <= maxWeightAgeDays * 86400000 &&
      Number.isFinite(Number(breadth?.totalWeight)) &&
      Math.abs(Number(breadth.totalWeight) - 100) <= 0.5 &&
      Number(breadth?.constituentCount) >= 5;
    // A fresh membership-only snapshot is useful context, but it cannot confirm
    // heavyweight direction. Surface the missing official weights explicitly.
    const breadthIsFresh = Number.isFinite(breadthReceivedAt) &&
      now - breadthReceivedAt <= 60000 && breadthReceivedAt - now <= 30000;
    const breadthIndexMatches = !technical.index ||
      String(breadth?.index || "").toUpperCase() === String(technical.index).toUpperCase();
    if (breadth?.valid && breadth?.mode === "UNWEIGHTED_ADVANCE_DECLINE" &&
        allowedBreadthSources && breadthIsFresh && breadthIndexMatches) {
      const exchange = String(breadth.exchange || "").toUpperCase();
      return {
        action: "WAIT",
        reason: exchange + "_OFFICIAL_WEIGHTED_COMPONENTS_NOT_CONFIGURED"
      };
    }
    // Heavyweight confirmation requires verified constituent weights; unweighted breadth is never enough.
    if (!breadth?.valid || !weightedMode || !allowedBreadthSources ||
        !breadthIsFresh || !breadthIndexMatches) {
      return { action: "WAIT", reason: "OFFICIAL_CONSTITUENT_BREADTH_MISSING_STALE_OR_CONFLICTING" };
    }
    // A verified mixed breadth snapshot is neutral, not a directional veto.
    // A fresh, verified opposite-side breadth remains a hard block.
    if (breadth.status === opposingWeightedBreadth) {
      return { action: "WAIT", reason: "WEIGHTED_BREADTH_OPPOSES_TECHNICAL_BIAS" };
    }
    const chains = Array.isArray(input.chains) ? input.chains : [];
    const chainSummaries = chains.map(chain => summarizeChain(chain, now));
    if (chainSummaries.some(item => item.reason === "OPTION_CHAIN_STALE_OR_UNVERIFIED")) {
      return { action: "WAIT", reason: "OPTION_CHAIN_STALE_OR_UNVERIFIED" };
    }
    const summaries = chainSummaries.filter(item => item.valid);
    if (!summaries.length) {
      const reasons = chainSummaries.filter(item => item.reason).map(item => {
        if (item.reason !== "CHANGE_IN_OI_DATA_NOT_READY") return item.reason;
        const expiryLabel = item.expiry || "EXPIRY";
        return item.reason + " " + expiryLabel +
          " • FULL " + item.oiRows + "/" + item.rowCount + " (MIN " + item.requiredOiRows + ")" +
          " • CURRENT " + item.currentOiRows + "/" + item.rowCount +
          " • PREVIOUS " + item.previousOiRows + "/" + item.rowCount +
          " • CURRENT ONLY " + item.currentOnlyRows +
          " • PREVIOUS ONLY " + item.previousOnlyRows;
      });
      return {
        action: "WAIT",
        reason: "VALID_OPTION_CHAIN_NOT_READY" +
          (reasons.length ? " • " + reasons.join(" / ") : "")
      };
    }
    if (new Set(summaries.map(item => item.expiry)).size < 2) {
      return { action: "WAIT", reason: "TWO_DISTINCT_OPTION_EXPIRIES_REQUIRED" };
    }
    const bullishExpiries = summaries.filter(item =>
      item.pcr >= 1.05 && item.putOiChange > 0 && item.putOiChange > item.callOiChange
    );
    const bearishExpiries = summaries.filter(item =>
      item.pcr <= 0.95 && item.callOiChange > 0 && item.callOiChange > item.putOiChange
    );
    if (bullishExpiries.length && bearishExpiries.length) {
      return { action: "WAIT", reason: "OPTION_EXPIRIES_DIRECTION_CONFLICT" };
    }
    const directional = side === "BULLISH" ? bullishExpiries : bearishExpiries;
    const opposing = side === "BULLISH" ? bearishExpiries : bullishExpiries;
    if (opposing.length) {
      return { action: "WAIT", reason: "OPTION_EXPIRY_CONFLICTS_WITH_TECHNICAL_BIAS" };
    }
    // At least one distinct expiry must confirm; a neutral second expiry is
    // tolerated, but any opposing expiry remains a hard block.
    if (!directional.length) {
      return { action: "WAIT", reason: "TWO_EXPIRY_DIRECTIONAL_CONFIRMATION_MISSING" };
    }
    const expiryConfirmationPoints = directional.length === summaries.length ? 2 : 1;
    const futuresConfirmationPoints = futuresVolumeBelowAverage ? 0 : 1;
    const breadthConfirmationPoints = breadth.status === expectedWeightedBreadth ? 1 : 0;
    const confirmationScore = expiryConfirmationPoints +
      futuresConfirmationPoints + breadthConfirmationPoints;
    if (confirmationScore < 2) {
      return {
        action: "WAIT",
        reason: "INSUFFICIENT_INDEPENDENT_CONFIRMATIONS • " + confirmationScore + "/4"
      };
    }
    const rows = directional.flatMap(item => item.rows);
    const spot = Number(input.spot);
    if (!Number.isFinite(spot) || spot <= 0 ||
        directional.some(item => Math.abs(item.spot - spot) / spot > 0.005)) {
      return { action: "WAIT", reason: "SPOT_REFERENCE_MISMATCH" };
    }
    const priceAction = input.priceAction;
    if (!priceAction?.valid || priceAction.side !== side) {
      return { action: "WAIT", reason: priceAction?.reason || "PRICE_ACTION_RETEST_NOT_CONFIRMED" };
    }
    if (![priceAction.entry, priceAction.stopLoss, priceAction.target, priceAction.riskPct, priceAction.rewardRisk].every(Number.isFinite) ||
        priceAction.riskPct <= 0 || priceAction.riskPct > 1 || priceAction.rewardRisk < 1.5 ||
        !(side === "BULLISH" ? priceAction.stopLoss < priceAction.entry && priceAction.target > priceAction.entry :
          priceAction.stopLoss > priceAction.entry && priceAction.target < priceAction.entry)) {
      return { action: "WAIT", reason: "PRICE_RISK_LIMIT_EXCEEDED_OR_PLAN_INVALID" };
    }
    // Longer timeframe candles may close hours before the latest spot/option quote.
    // Never pass a historical entry plan forward when its entry is detached from live spot.
    const entrySpotGapPct = Math.abs(priceAction.entry - spot) / spot * 100;
    if (!Number.isFinite(entrySpotGapPct) || entrySpotGapPct > 0.5) {
      return { action: "WAIT", reason: "PRICE_ACTION_ENTRY_TOO_FAR_FROM_LIVE_SPOT" };
    }
    const selection = root.MarketMath?.selectOptionContract(rows, side, spot, {
      maxSpreadPct: 3,
      maxStrikeDistancePct: 1.25
    });
    if (!selection?.available) {
      return { action: "WAIT", reason: selection?.reason || "NO_LIQUID_OPTION_CONTRACT" };
    }
    const contract = selection.contract;
    if (!Number.isInteger(Number(contract.lotSize)) || Number(contract.lotSize) <= 0) {
      return { action: "WAIT", reason: "OFFICIAL_OPTION_LOT_SIZE_NOT_READY" };
    }
    if (contract.greeksAvailable && (contract.delta == null ||
        Math.abs(contract.delta) < 0.30 || Math.abs(contract.delta) > 0.70)) {
      return { action: "WAIT", reason: "OPTION_DELTA_OUTSIDE_0_30_TO_0_70" };
    }
    return {
      action: "PRELIMINARY_CANDIDATE",
      side,
      optionType: side === "BULLISH" ? "CE" : "PE",
      contract,
      pcr: Number((directional.reduce((sum, item) => sum + item.pcr, 0) / directional.length).toFixed(2)),
      oiChange: {
        call: directional.reduce((sum, item) => sum + item.callOiChange, 0),
        put: directional.reduce((sum, item) => sum + item.putOiChange, 0)
      },
      expiriesCompared: [...new Set(directional.map(item => item.expiry))],
      confirmationScore,
      confirmationMaxScore: 4,
      confirmationBreakdown: {
        futuresVolume: futuresConfirmationPoints,
        weightedBreadth: breadthConfirmationPoints,
        optionExpiries: expiryConfirmationPoints
      },
      priceActionLevel: priceAction.level,
      underlyingPlan: {
        entry: priceAction.entry, stopLoss: priceAction.stopLoss, target: priceAction.target,
        riskPct: priceAction.riskPct, rewardRisk: priceAction.rewardRisk
      },
      reason: contract.greeksAvailable
        ? "PRELIMINARY ONLY • COMPLETED-CANDLE RETEST + RISK CHECK PASSED; INDEPENDENT CONFIRMATIONS " + confirmationScore + "/4"
        : "PRELIMINARY ONLY • GREEKS UNAVAILABLE; COMPLETED-CANDLE RETEST + RISK CHECK PASSED; INDEPENDENT CONFIRMATIONS " + confirmationScore + "/4"
    };
  }

  root.MultiIndexOptionEngine = Object.freeze({ evaluate, summarizeChain });
})(typeof window !== "undefined" ? window : globalThis);
