"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(
  path.join(__dirname, "..", "dashboard-layout.js"),
  "utf8"
);

test("live Market Overview sparklines include the latest validated quote", () => {
  assert.ok(source.includes("const sparklineCandles = candles.slice();"));
  assert.ok(source.includes("sparklineCandles.push({ close: price });"));
  assert.ok(source.includes("candles: sparklineCandles, signal, state"));
});

test("each index renders its own fresh 5-minute candles without a global six-index gate", () => {
  const start = source.indexOf("function getIndexData(");
  const end = source.indexOf("  function renderDashboardCards()", start);
  assert.ok(start >= 0 && end > start, "per-index Overview card builder must exist");
  const body = source.slice(start, end);
  assert.ok(body.includes("const hasPrimaryOverviewRow = Boolean(fiveMinute && fiveMinute.overviewBatchReady === true)"));
  assert.ok(body.includes('const freshFiveMinuteCandles = scannerMode === "live" && hasPrimaryOverviewRow'));
  assert.ok(body.includes('const candles = hasPrimaryOverviewRow && (freshFiveMinuteCandles || scannerMode === "historical")'));
  assert.ok(body.includes(': hasPrimaryOverviewRow ? "PRICE" : "LOADING";'));
  assert.equal(body.includes("primaryBatchReady"), false,
    "another index must not gate this index's candles");

  const cardsStart = source.indexOf("function renderDashboardCards()");
  const cardsEnd = source.indexOf("  function renderPreviousDayLevels()", cardsStart);
  const cardsBody = source.slice(cardsStart, cardsEnd);
  assert.ok(cardsBody.includes("INDEXES.map(index => getIndexData(index, rows, scannerMode, now))"));
  assert.equal(cardsBody.includes("hasCompletePrimaryOverview(rows)"), false);
});
