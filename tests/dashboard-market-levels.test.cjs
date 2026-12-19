"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { calculatePreviousSessionLevels } = require("../dashboard-market-levels.js");

function sessionCandles(day, count = 75, offset = 0) {
  const sessionStart = Date.parse(day + "T03:45:00.000Z"); // 09:15 Asia/Kolkata
  return Array.from({ length: count }, (_, index) => {
    const open = 22000 + offset + index;
    return {
      timestamp: new Date(sessionStart + index * 5 * 60000).toISOString(),
      open,
      high: open + (index === count - 1 ? 35 : 3),
      low: open - (index === 12 ? 28 : 2),
      close: open + 1
    };
  });
}

test("on a weekend, uses the latest complete trading session", () => {
  const candles = [
    ...sessionCandles("2026-12-17", 75, 0),
    ...sessionCandles("2026-12-18", 75, 100)
  ];
  const levels = calculatePreviousSessionLevels(
    candles, Date.parse("2026-12-19T10:00:00.000Z"), 5, 60
  );
  assert.equal(levels.date, "2026-12-18");
  assert.equal(levels.candleCount, 75);
  assert.equal(levels.high, 22100 + 74 + 35);
  assert.equal(levels.low, 22112 - 28);
});

test("during a trading session, excludes the current session and uses the previous session", () => {
  const candles = [
    ...sessionCandles("2026-12-17", 75, 0),
    ...sessionCandles("2026-12-18", 20, 100)
  ];
  const levels = calculatePreviousSessionLevels(
    candles, Date.parse("2026-12-18T06:00:00.000Z"), 5, 60
  );
  assert.equal(levels.date, "2026-12-17");
  assert.equal(levels.candleCount, 75);
  assert.equal(levels.high, 22000 + 74 + 35);
  assert.equal(levels.low, 22000 + 12 - 28);
});

test("does not publish levels from an incomplete or undersized session", () => {
  const candles = sessionCandles("2026-12-18", 59, 0);
  const levels = calculatePreviousSessionLevels(
    candles, Date.parse("2026-12-19T10:00:00.000Z"), 5, 60
  );
  assert.equal(levels, null);
});

test("ignores weekends, outside-session candles, malformed bars and unfinished candles", () => {
  const candles = [
    ...sessionCandles("2026-12-17", 75, 0),
    ...sessionCandles("2026-12-19", 75, 500), // Saturday
    {
      timestamp: "2026-12-18T03:40:00.000Z", // Friday before 09:15 IST
      open: 1, high: 99999, low: 1, close: 2
    },
    {
      timestamp: "2026-12-18T09:55:00.000Z", // Friday 15:25 IST, unfinished at 15:29
      open: 1, high: 99999, low: 1, close: 2
    }
  ];
  const now = Date.parse("2026-12-18T09:59:00.000Z"); // Friday 15:29 IST
  const levels = calculatePreviousSessionLevels(candles, now, 5, 60);
  assert.equal(levels.date, "2026-12-17");
  assert.equal(levels.high, 22000 + 20 + 35);
  assert.equal(levels.low, 22000 + 12 - 28);
});
