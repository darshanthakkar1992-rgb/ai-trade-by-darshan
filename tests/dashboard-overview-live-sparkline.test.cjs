"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync("dashboard-layout.js", "utf8");
const script = fs.readFileSync("script.js", "utf8");

function loadSparklineHistory() {
  const start = source.indexOf("function dashboardLiveSparklineCandles(");
  const end = source.indexOf("\\n  function freshIndexQuote(", start);
  assert.ok(start >= 0 && end > start, "live sparkline history helper must exist");
  const context = { Map, Number, Array };
  vm.runInNewContext(source.slice(start, end), context);
  return context;
}

test("live Overview sparklines accumulate distinct validated ticks even without candle history", () => {
  const context = loadSparklineHistory();
  const first = context.dashboardLiveSparklineCandles("NIFTY", [], 23500, 1000, true);
  const duplicate = context.dashboardLiveSparklineCandles("NIFTY", [], 23500, 1000, true);
  const second = context.dashboardLiveSparklineCandles("NIFTY", [], 23508, 2000, true);
  assert.equal(first.length, 1);
  assert.equal(duplicate.length, 1, "the same quote timestamp is not duplicated");
  assert.equal(second.length, 2, "a later quote creates a moving line without candle readiness");
  assert.equal(Number(second[1].close), 23508);
});

test("Overview sparkline history is isolated per index and capped at 14 points", () => {
  const context = loadSparklineHistory();
  for (let i = 1; i <= 20; i++) {
    context.dashboardLiveSparklineCandles("NIFTY", [], 23500 + i, i * 1000, true);
  }
  const nifty = context.dashboardLiveSparklineCandles("NIFTY", [], 23521, 21000, true);
  const bank = context.dashboardLiveSparklineCandles("BANKNIFTY", [], 51000, 1000, true);
  assert.equal(nifty.length, 14);
  assert.equal(bank.length, 1);
});

test("official close and historical snapshots do not append false live ticks", () => {
  const context = loadSparklineHistory();
  const initial = context.dashboardLiveSparklineCandles("NIFTY", [{close: 23450},{close: 23460}], 23470, 1000, false);
  const unchanged = context.dashboardLiveSparklineCandles("NIFTY", [{close: 23450},{close: 23460}], 23470, 2000, false);
  assert.equal(initial.length, 2);
  assert.equal(unchanged.length, 2);
});

test("REST quote batches and WebSocket tick batches directly refresh the Overview", () => {
  assert.match(script, /window\\.AITradeRefreshDashboardOverview\\?\\.\\(\\)/);
  assert.match(source, /window\\.AITradeRefreshDashboardOverview = renderDashboardCards/);
  assert.match(source, /window\\.addEventListener\\("ai-trade-index-quotes-updated", \\(\\) => \\{\\s*\/\/ Keep the Overview cards current/);
});
