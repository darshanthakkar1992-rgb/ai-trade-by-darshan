"use strict";

(function (root) {
  const ALLOWED_SOURCES = Object.freeze({
    NSE: "NSE_OFFICIAL_CONSTITUENT_FILE",
    BSE: "BSE_OFFICIAL_CONSTITUENT_FILE"
  });
  const MAX_CONSTITUENT_AGE_DAYS = 45;
  const MAX_QUOTE_AGE_MS = 60000;

  function invalid(reason, extra = {}) {
    return { valid: false, status: "BREADTH NOT READY", reason, ...extra };
  }

  function evaluate(snapshot, now = Date.now()) {
    if (!snapshot || typeof snapshot !== "object") return invalid("SNAPSHOT_MISSING");
    const exchange = String(snapshot.exchange || "").toUpperCase();
    if (!["NSE", "BSE"].includes(exchange) || snapshot.source !== ALLOWED_SOURCES[exchange]) {
      return invalid("UNVERIFIED_EXCHANGE_SOURCE");
    }
    const expectedWeightSource = exchange === "NSE"
      ? "NSE_DATA_INTELLIGENCE_COMPONENT_STOCKS"
      : "BSE_OFFICIAL_INDEX_COMPONENT_WEIGHTS";
    if (snapshot.weightSource !== expectedWeightSource) return invalid("UNVERIFIED_WEIGHT_SOURCE");
    const weightAsOf = Date.parse(snapshot.weightAsOf || "");
    const maxWeightAgeDays = exchange === "NSE" ? 45 : 100;
    if (!Number.isFinite(weightAsOf) || weightAsOf > now + 86400000 ||
        now - weightAsOf > maxWeightAgeDays * 86400000) {
      return invalid("WEIGHT_SOURCE_STALE_OR_INVALID");
    }
    const asOf = Date.parse(snapshot.asOf || "");
    if (!Number.isFinite(asOf) || asOf > now + 86400000 ||
        now - asOf > MAX_CONSTITUENT_AGE_DAYS * 86400000) {
      return invalid("CONSTITUENT_FILE_STALE_OR_INVALID");
    }
    const receivedAt = Date.parse(snapshot.receivedAt || "");
    if (!Number.isFinite(receivedAt) || receivedAt > now + 30000 ||
        now - receivedAt > MAX_QUOTE_AGE_MS) {
      return invalid("QUOTE_SNAPSHOT_STALE_OR_INVALID");
    }
    const members = snapshot.constituents;
    const quotes = snapshot.quotes;
    if (!Array.isArray(members) || !Array.isArray(quotes) || members.length < 5 ||
        members.length !== quotes.length) return invalid("INCOMPLETE_CONSTITUENT_QUOTES");
    const memberMap = new Map();
    for (const member of members) {
      const symbol = String(member?.symbol || "").trim().toUpperCase();
      const key = String(member?.instrumentKey || "").trim();
      const weight = Number(member?.weight);
      if (!symbol || !key || !Number.isFinite(weight) || weight <= 0 || memberMap.has(symbol)) {
        return invalid("INVALID_OR_DUPLICATE_CONSTITUENT");
      }
      memberMap.set(symbol, { instrumentKey: key, weight });
    }
    const totalWeight = [...memberMap.values()].reduce((sum, item) => sum + item.weight, 0);
    if (Math.abs(totalWeight - 100) > 0.5) {
      return invalid("WEIGHTS_DO_NOT_SUM_TO_100", { totalWeight });
    }
    const quoteMap = new Map();
    for (const quote of quotes) {
      const symbol = String(quote?.symbol || "").trim().toUpperCase();
      if (!symbol || quoteMap.has(symbol)) return invalid("INVALID_OR_DUPLICATE_QUOTE");
      quoteMap.set(symbol, quote);
    }
    if (quoteMap.size !== memberMap.size ||
        [...memberMap.keys()].some(symbol => !quoteMap.has(symbol))) {
      return invalid("CONSTITUENT_MEMBERSHIP_MISMATCH");
    }
    let weightedChange = 0;
    let advancers = 0;
    let decliners = 0;
    let unchanged = 0;
    for (const [symbol, member] of memberMap) {
      const quote = quoteMap.get(symbol);
      if (String(quote.instrumentKey || "") !== member.instrumentKey) {
        return invalid("INSTRUMENT_KEY_MISMATCH");
      }
      const last = Number(quote.lastPrice);
      const previous = Number(quote.previousClose);
      if (![last, previous].every(Number.isFinite) || last <= 0 || previous <= 0) {
        return invalid("INVALID_CONSTITUENT_PRICE");
      }
      const changePct = ((last - previous) / previous) * 100;
      weightedChange += member.weight * changePct;
      if (changePct > 0.0001) advancers++;
      else if (changePct < -0.0001) decliners++;
      else unchanged++;
    }
    weightedChange /= totalWeight;
    const majority = Math.ceil(memberMap.size * 0.6);
    let confirmation = "MIXED / NO BREADTH CONFIRMATION";
    if (weightedChange >= 0.05 && advancers >= majority) confirmation = "BULLISH BREADTH CONFIRM";
    else if (weightedChange <= -0.05 && decliners >= majority) confirmation = "BEARISH BREADTH CONFIRM";
    return {
      valid: true,
      mode: "WEIGHTED_CONSTITUENT",
      status: confirmation,
      index: String(snapshot.index || "").toUpperCase(),
      exchange,
      source: snapshot.source,
      weightSource: snapshot.weightSource,
      weightAsOf: new Date(weightAsOf).toISOString().slice(0, 10),
      asOf: new Date(asOf).toISOString().slice(0, 10),
      constituentCount: memberMap.size,
      totalWeight,
      weightedChangePct: weightedChange,
      advancers,
      decliners,
      unchanged,
      requiredBreadth: majority,
      receivedAt: new Date(receivedAt).toISOString()
    };
  }


  // Membership-only mode: intentionally unweighted. Never label this as heavyweight confirmation.
  function evaluateAdvanceDecline(snapshot, now = Date.now()) {
    if (!snapshot || typeof snapshot !== "object") return invalid("SNAPSHOT_MISSING");
    const exchange = String(snapshot.exchange || "").toUpperCase();
    if (!["NSE", "BSE"].includes(exchange) || snapshot.source !== ALLOWED_SOURCES[exchange]) {
      return invalid("UNVERIFIED_EXCHANGE_SOURCE");
    }
    const asOf = Date.parse(snapshot.asOf || "");
    const receivedAt = Date.parse(snapshot.receivedAt || "");
    if (!Number.isFinite(asOf) || asOf > now + 86400000 ||
        now - asOf > MAX_CONSTITUENT_AGE_DAYS * 86400000) {
      return invalid("CONSTITUENT_FILE_STALE_OR_INVALID");
    }
    if (!Number.isFinite(receivedAt) || receivedAt > now + 30000 ||
        now - receivedAt > MAX_QUOTE_AGE_MS) {
      return invalid("QUOTE_SNAPSHOT_STALE_OR_INVALID");
    }
    const members = snapshot.constituents;
    const quotes = snapshot.quotes;
    if (!Array.isArray(members) || !Array.isArray(quotes) || members.length < 5 ||
        members.length !== quotes.length) return invalid("INCOMPLETE_CONSTITUENT_QUOTES");
    const memberMap = new Map();
    for (const member of members) {
      const symbol = String(member?.symbol || "").trim().toUpperCase();
      const key = String(member?.instrumentKey || "").trim();
      if (!symbol || !key || memberMap.has(symbol)) return invalid("INVALID_OR_DUPLICATE_CONSTITUENT");
      memberMap.set(symbol, key);
    }
    const quoteMap = new Map();
    for (const quote of quotes) {
      const symbol = String(quote?.symbol || "").trim().toUpperCase();
      if (!symbol || quoteMap.has(symbol)) return invalid("INVALID_OR_DUPLICATE_QUOTE");
      quoteMap.set(symbol, quote);
    }
    if (quoteMap.size !== memberMap.size ||
        [...memberMap.keys()].some(symbol => !quoteMap.has(symbol))) {
      return invalid("CONSTITUENT_MEMBERSHIP_MISMATCH");
    }
    let totalChangePct = 0, advancers = 0, decliners = 0, unchanged = 0;
    for (const [symbol, key] of memberMap) {
      const quote = quoteMap.get(symbol);
      if (String(quote.instrumentKey || "") !== key) return invalid("INSTRUMENT_KEY_MISMATCH");
      const last = Number(quote.lastPrice), previous = Number(quote.previousClose);
      if (![last, previous].every(Number.isFinite) || last <= 0 || previous <= 0) {
        return invalid("INVALID_CONSTITUENT_PRICE");
      }
      const changePct = ((last - previous) / previous) * 100;
      totalChangePct += changePct;
      if (changePct > 0.0001) advancers++;
      else if (changePct < -0.0001) decliners++;
      else unchanged++;
    }
    const averageChangePct = totalChangePct / memberMap.size;
    const requiredBreadth = Math.ceil(memberMap.size * 0.6);
    let status = "MIXED / NO ADVANCE-DECLINE CONFIRMATION";
    if (averageChangePct >= 0.05 && advancers >= requiredBreadth) status = "BULLISH ADVANCE/DECLINE BREADTH";
    else if (averageChangePct <= -0.05 && decliners >= requiredBreadth) status = "BEARISH ADVANCE/DECLINE BREADTH";
    return {
      valid: true, mode: "UNWEIGHTED_ADVANCE_DECLINE", status,
      label: "ADVANCE/DECLINE BREADTH • NOT HEAVYWEIGHT CONFIRMATION",
      index: String(snapshot.index || "").toUpperCase(), exchange,
      source: snapshot.source, asOf: new Date(asOf).toISOString().slice(0, 10),
      constituentCount: memberMap.size, averageChangePct,
      advancers, decliners, unchanged, requiredBreadth,
      receivedAt: new Date(receivedAt).toISOString()
    };
  }

  root.MultiIndexBreadth = Object.freeze({ evaluate, evaluateAdvanceDecline });
})(typeof window !== "undefined" ? window : globalThis);
