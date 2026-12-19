"use strict";

(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.DashboardMarketLevels = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  const IST_DAY = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
  });
  const IST_PARTS = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", weekday: "short", hour: "2-digit", minute: "2-digit",
    hourCycle: "h23"
  });
  const VALID_WEEKDAYS = new Set(["Mon", "Tue", "Wed", "Thu", "Fri"]);

  function getParts(date) {
    return Object.fromEntries(IST_PARTS.formatToParts(date).map(part => [part.type, part.value]));
  }

  function readBar(item) {
    if (Array.isArray(item)) {
      return {
        timestamp: item[0],
        open: Number(item[1]), high: Number(item[2]),
        low: Number(item[3]), close: Number(item[4])
      };
    }
    return {
      timestamp: item?.timestamp,
      open: Number(item?.open), high: Number(item?.high),
      low: Number(item?.low), close: Number(item?.close)
    };
  }

  function calculatePreviousSessionLevels(rawCandles, now = Date.now(), intervalMinutes = 5, minimumBars = 60) {
    const nowMs = now instanceof Date ? now.getTime() :
      typeof now === "number" ? now : Date.parse(now);
    const interval = Number(intervalMinutes);
    const requiredBars = Number(minimumBars);
    if (!Array.isArray(rawCandles) || !Number.isFinite(nowMs) ||
        !Number.isFinite(interval) || interval <= 0 ||
        !Number.isInteger(requiredBars) || requiredBars < 1) return null;

    const today = IST_DAY.format(new Date(nowMs));
    const sessions = new Map();
    const intervalMs = interval * 60000;

    for (const item of rawCandles) {
      const bar = readBar(item);
      const start = Date.parse(bar.timestamp || "");
      if (!Number.isFinite(start) ||
          ![bar.open, bar.high, bar.low, bar.close].every(value => Number.isFinite(value) && value > 0) ||
          bar.high < Math.max(bar.open, bar.close) ||
          bar.low > Math.min(bar.open, bar.close) ||
          bar.high < bar.low || start + intervalMs > nowMs) continue;

      const startDate = new Date(start);
      const endDate = new Date(start + intervalMs - 1);
      const startParts = getParts(startDate);
      const endParts = getParts(endDate);
      const sessionDate = IST_DAY.format(startDate);
      if (!VALID_WEEKDAYS.has(startParts.weekday) || startParts.weekday !== endParts.weekday ||
          IST_DAY.format(endDate) !== sessionDate) continue;

      const startMinute = Number(startParts.hour) * 60 + Number(startParts.minute);
      const endMinute = Number(endParts.hour) * 60 + Number(endParts.minute);
      if (startMinute < 9 * 60 + 15 || endMinute >= 15 * 60 + 30) continue;

      if (!sessions.has(sessionDate)) sessions.set(sessionDate, []);
      sessions.get(sessionDate).push(bar);
    }

    const hasCurrentSession = sessions.has(today);
    const eligibleDates = [...sessions.keys()]
      .filter(date => date <= today && (!hasCurrentSession || date < today))
      .sort();
    if (!eligibleDates.length) return null;

    const previousDate = eligibleDates[eligibleDates.length - 1];
    const bars = sessions.get(previousDate)
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    if (bars.length < requiredBars) return null;

    const high = Math.max(...bars.map(bar => bar.high));
    const low = Math.min(...bars.map(bar => bar.low));
    if (!Number.isFinite(high) || !Number.isFinite(low) || high < low) return null;

    return Object.freeze({
      date: previousDate,
      high,
      low,
      candleCount: bars.length,
      intervalMinutes: interval
    });
  }

  return Object.freeze({ calculatePreviousSessionLevels });
});
