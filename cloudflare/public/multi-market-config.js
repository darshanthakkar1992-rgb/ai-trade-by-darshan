"use strict";

/*
 * Multi-index / multi-timeframe scanner registry.
 * This is a discovery and validation layer only: it never invents instrument keys
 * and never marks a market feed live until an official instrument-master match
 * and fresh market data have both been validated.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.MultiMarketConfig = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const INDEXES = Object.freeze([
    { id: "NIFTY", exchange: "NSE", aliases: ["Nifty 50", "NIFTY 50"], optionEligible: true },
    { id: "BANKNIFTY", exchange: "NSE", aliases: ["Nifty Bank", "NIFTY BANK", "BANKNIFTY"], optionEligible: true },
    { id: "FINNIFTY", exchange: "NSE", aliases: ["Nifty Financial Services", "NIFTY FIN SERVICE", "FINNIFTY"], optionEligible: true },
    { id: "MIDCPNIFTY", exchange: "NSE", aliases: ["Nifty Midcap Select", "NIFTY MID SELECT", "MIDCPNIFTY"], optionEligible: true },
    { id: "SENSEX", exchange: "BSE", aliases: ["SENSEX", "BSE SENSEX"], optionEligible: true },
    { id: "BANKEX", exchange: "BSE", aliases: ["BANKEX", "BSE BANKEX"], optionEligible: true }
  ]);

  // Upstox V3 minute-candle intervals. Higher periods are derived only from
  // validated minute candles until a dedicated daily/weekly/monthly feed exists.
  const MINUTE_TIMEFRAMES = Object.freeze([1, 2, 3, 5, 10, 15, 30, 60, 120, 240]);
  const REQUIRED_CANDLE_COUNT = 60;

  function normalize(value) {
    return String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  }

  function resolveIndexInstrument(masterRows) {
    if (!Array.isArray(masterRows)) return [];
    const resolved = [];
    for (const index of INDEXES) {
      const aliases = new Set(index.aliases.map(normalize));
      const matches = masterRows.filter(row => {
        const segment = String(row?.segment || "").toUpperCase();
        const exchangeMatches = index.exchange === "NSE"
          ? segment === "NSE_INDEX"
          : segment === "BSE_INDEX";
        if (!exchangeMatches || typeof row?.instrument_key !== "string" || !row.instrument_key) return false;
        const names = [row.trading_symbol, row.name, row.short_name, row.underlying_symbol].map(normalize);
        return names.some(name => aliases.has(name));
      });
      // Ambiguous master matches are intentionally not auto-selected.
      if (matches.length === 1) {
        resolved.push({
          id: index.id,
          exchange: index.exchange,
          instrumentKey: matches[0].instrument_key,
          tradingSymbol: matches[0].trading_symbol || matches[0].name || index.id,
          optionEligible: index.optionEligible,
          status: "INSTRUMENT_RESOLVED"
        });
      } else {
        resolved.push({
          id: index.id,
          exchange: index.exchange,
          instrumentKey: null,
          optionEligible: index.optionEligible,
          status: matches.length ? "AMBIGUOUS_INSTRUMENT" : "INSTRUMENT_NOT_FOUND"
        });
      }
    }
    return resolved;
  }

  function buildScanPlan(resolvedIndexes, timeframes = MINUTE_TIMEFRAMES) {
    if (!Array.isArray(resolvedIndexes) || !Array.isArray(timeframes)) return [];
    const validIndexes = resolvedIndexes.filter(item =>
      item && typeof item.id === "string" &&
      item.status === "INSTRUMENT_RESOLVED" &&
      typeof item.instrumentKey === "string" && item.instrumentKey.length > 0
    );
    const validFrames = [...new Set(timeframes.map(Number))]
      .filter(value => MINUTE_TIMEFRAMES.includes(value))
      .sort((a, b) => a - b);
    return validIndexes.flatMap(index => validFrames.map(interval => ({
      index: index.id,
      exchange: index.exchange,
      instrumentKey: index.instrumentKey,
      interval,
      requiredCandles: REQUIRED_CANDLE_COUNT,
      status: "PENDING_VALIDATED_FEED"
    })));
  }

  function validateCandleSnapshot(payload, expectedInstrumentKey, expectedInterval, now = Date.now()) {
    if (!payload || payload.ok !== true || payload.provider !== "UPSTOX" ||
        payload.instrumentKey !== expectedInstrumentKey ||
        Number(payload.interval) !== Number(expectedInterval) ||
        !Array.isArray(payload.data?.data?.candles)) {
      return { valid: false, reason: "FEED_IDENTITY_OR_SHAPE_MISMATCH" };
    }
    const receivedAt = Date.parse(payload.receivedAt || "");
    if (!Number.isFinite(receivedAt) || now - receivedAt > 120000 || receivedAt - now > 30000) {
      return { valid: false, reason: "FEED_STALE_OR_FUTURE_DATED" };
    }
    const candles = payload.data.data.candles;
    if (candles.length < REQUIRED_CANDLE_COUNT) {
      return { valid: false, reason: "INSUFFICIENT_CANDLE_HISTORY" };
    }
    let previous = -Infinity;
    for (const candle of candles) {
      if (!Array.isArray(candle) || candle.length < 5) return { valid: false, reason: "MALFORMED_CANDLE" };
      const timestamp = Date.parse(candle[0]);
      const [open, high, low, close] = candle.slice(1, 5).map(Number);
      if (!Number.isFinite(timestamp) || timestamp <= previous ||
          ![open, high, low, close].every(value => Number.isFinite(value) && value > 0) ||
          high < Math.max(open, close) || low > Math.min(open, close) || high < low) {
        return { valid: false, reason: "INVALID_OHLC_OR_CHRONOLOGY" };
      }
      previous = timestamp;
    }
    return { valid: true, candleCount: candles.length, receivedAt: new Date(receivedAt).toISOString() };
  }

  return Object.freeze({
    INDEXES,
    MINUTE_TIMEFRAMES,
    REQUIRED_CANDLE_COUNT,
    resolveIndexInstrument,
    buildScanPlan,
    validateCandleSnapshot
  });
});
