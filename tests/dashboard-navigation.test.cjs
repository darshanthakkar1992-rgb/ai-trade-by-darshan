"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const layout = fs.readFileSync("dashboard-layout.js", "utf8");
const html = fs.readFileSync("index.html", "utf8");
const styles = fs.readFileSync("styles.css", "utf8");

test("main Dashboard does not show the Upstox provider/read-only banner", () => {
  assert.doesNotMatch(layout, /UPSTOX DATA\s*•\s*READ-ONLY/i);
  assert.doesNotMatch(layout, /Verified Upstox 5-minute candles/i);
  assert.doesNotMatch(layout, /dashboardDataSource|dashboard-data-panel/);
  assert.doesNotMatch(html, /Upstox market data\s*•\s*Signal-only mode/i);
});

test("Market Overview and per-index chart detail are separate dashboard panels", () => {
  assert.match(layout, /id="dashboardMarketOverviewContent"/);
  assert.match(layout, /id="dashboardIndexDetail"/);
  assert.match(layout, /id="dashboardBackToOverview"/);
  assert.match(layout, /id="dashboardDetailTitle"/);
});

test("each index opens its own chart detail page without selecting the Live Signals tab", () => {
  assert.match(layout, /function openIndexDetail\(index\)/);
  assert.match(layout, /article\.addEventListener\("click", \(\) => openIndexDetail\(item\.index\)\)/);
  assert.match(layout, /activateView\("dashboard"\)/);
  assert.doesNotMatch(layout, /activateView\("signals"\);\s*byId\("dashboardChartMount"\)/);
});

test("chart, timeframe, overview and option-chain mounts belong to index detail, not Live Signals", () => {
  const detailStart = layout.indexOf('id="dashboardIndexDetail"');
  const signalsStart = layout.indexOf('id="view-signals"');
  const detailMarkup = layout.slice(detailStart, signalsStart);
  const signalsMarkup = layout.slice(signalsStart, layout.indexOf('id="view-orders"'));
  for (const id of ["dashboardModeMount", "dashboardInstallMount", "dashboardChartMount", "dashboardOverviewMount", "dashboardOptionMount"]) {
    assert.ok(detailMarkup.includes('id="' + id + '"'), id + " must be in the index detail page");
    assert.ok(!signalsMarkup.includes('id="' + id + '"'), id + " must not be in Live Signals");
  }
  assert.ok(signalsMarkup.includes('id="dashboardSignalCards"'));
});

test("Live Signals remains a separate tab for live signal cards and diagnostics", () => {
  assert.match(layout, /data-view="signals"/);
  assert.match(layout, /id="dashboardSignalCards"/);
  assert.match(layout, /Advanced feed and scanner diagnostics/);
});


test("Orders shows only NO ACTIVE ORDERS before any paper trade exists", () => {
  assert.match(layout, /id="dashboardOrdersEmpty"[^>]*>NO ACTIVE ORDERS/);
  assert.match(layout, /function renderOrdersState\(\)/);
  assert.match(layout, /getPositions\?\.\(\)/);
  assert.match(layout, /getHistory\?\.\(\)/);
  assert.match(layout, /if \(empty\) empty\.hidden = hasActiveOrders/);
  assert.match(layout, /multiPanel\.hidden = !hasActiveOrders && !hasMultiHistory/);
  assert.match(layout, /legacyPanel\.hidden = legacyCount === 0/);
});

test("Orders active and completed sections are hidden independently when empty", () => {
  assert.match(layout, /dashboard-active-orders-block/);
  assert.match(layout, /dashboard-completed-orders-block/);
  assert.match(layout, /activeBlock\.hidden = !hasActiveOrders/);
  assert.match(layout, /completedBlock\.hidden = !hasMultiHistory/);
  assert.match(styles, /\.orders-empty-state\[hidden\]/);
});
