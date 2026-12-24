const SUPPORTED_INTERVALS = new Set([1, 2, 3, 5, 10, 15, 30, 60, 120, 240]);
const MAX_INTRADAY_CACHE_SECONDS = 900;
const MIN_INTRADAY_CACHE_SECONDS = 1;
const DEFAULT_INTRADAY_CACHE_SECONDS = 15;

function istParts(timestamp) {
  const date = new Date(timestamp);
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date).map(part => [part.type, part.value]));
  const weekday = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    weekday: "short"
  }).format(date);
  return {
    date: parts.year + "-" + parts.month + "-" + parts.day,
    weekday
  };
}

/**
 * Cache an intraday candle response only until its next possible completed
 * candle. This reuses unchanged higher-timeframe data without delaying a new
 * completed 1m/2m/3m/5m candle. Outside the cash session, intraday data is
 * stable and receives a bounded 15-minute cache.
 */
export function intradayCandleCacheTtlSeconds(interval, now = Date.now()) {
  const minutes = Number(interval);
  if (!SUPPORTED_INTERVALS.has(minutes) || !Number.isFinite(now)) {
    return DEFAULT_INTRADAY_CACHE_SECONDS;
  }

  const { date, weekday } = istParts(now);
  if (!["Mon", "Tue", "Wed", "Thu", "Fri"].includes(weekday)) {
    return MAX_INTRADAY_CACHE_SECONDS;
  }

  const sessionStart = Date.parse(date + "T09:15:00+05:30");
  const sessionEnd = Date.parse(date + "T15:30:00+05:30");
  if (!Number.isFinite(sessionStart) || !Number.isFinite(sessionEnd)) {
    return DEFAULT_INTRADAY_CACHE_SECONDS;
  }
  if (now < sessionStart) return DEFAULT_INTRADAY_CACHE_SECONDS;
  if (now >= sessionEnd) return MAX_INTRADAY_CACHE_SECONDS;

  const intervalMs = minutes * 60000;
  const completedIntervals = Math.floor((now - sessionStart) / intervalMs);
  const nextCompletion = sessionStart + (completedIntervals + 1) * intervalMs;
  if (nextCompletion > sessionEnd) return MAX_INTRADAY_CACHE_SECONDS;

  const secondsUntilNextCompletion = Math.ceil((nextCompletion - now) / 1000);
  return Math.max(
    MIN_INTRADAY_CACHE_SECONDS,
    Math.min(MAX_INTRADAY_CACHE_SECONDS, secondsUntilNextCompletion)
  );
}
