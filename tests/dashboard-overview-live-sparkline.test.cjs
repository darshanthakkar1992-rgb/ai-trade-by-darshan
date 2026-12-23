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
  assert.match(source, /const sparklineCandles = candles\\.slice\\(\\);/);
  assert.match(
    source,
    /if \\(scannerMode === "live" && price != null && Number\\.isFinite\\(price\\) && price > 0\\) \\{\\s*sparklineCandles\\.push\\(\\{ close: price \\}\\);\\s*\\}/
  );
  assert.match(
    source,
    /return \\{ index, price, priceLabel, change, trend, candles: sparklineCandles,/
  );
});

test("each index renders its own fresh 5-minute candles without a global six-index gate", () => {
  const start = source.indexOf("function getIndexData(");
  const end = source.indexOf("  function renderDashboardCards()", start);
  assert.ok(start >= 0 && end > start, "per-index Overview card builder must exist");
  const body = source.slice(start, end);
  assert.ok(body.includes("const hasPrimaryOverviewRow = Boolean(fiveMinute && fiveMinute.overviewBatchReady === true)"));
  assert.ok(body.includes("const freshFiveMinuteCandles = scannerMode === \"live\" && hasPrimaryOverviewRow"));
  assert.ok(body.includes("const candles = hasPrimaryOverviewRow && (freshFiveMinuteCandles || scannerMode === \"historical\")"));
  assert.ok(body.includes(": hasPrimaryOverviewRow ? \"PRICE\" : \"LOADING\";"));
  assert.doesNotMatch(body, /primaryBatchReady/, "another index must not gate this index's candles");

  const cardsStart = source.indexOf("function renderDashboardCards()");
  const cardsEnd = source.indexOf("  function renderPreviousDayLevels()", cardsStart);
  const cardsBody = source.slice(cardsStart, cardsEnd);
  assert.ok(cardsBody.includes("INDEXES.map(index => getIndexData(index, rows, scannerMode, now))"));
  assert.doesNotMatch(cardsBody, /hasCompletePrimaryOverview\\(rows\\)/);
});
