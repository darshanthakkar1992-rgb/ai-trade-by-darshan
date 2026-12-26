"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const script = fs.readFileSync("script.js", "utf8");
const html = fs.readFileSync("index.html", "utf8");
const css = fs.readFileSync("styles.css", "utf8");
const sw = fs.readFileSync("sw.js", "utf8");
const publicScript = fs.readFileSync("cloudflare/public/script.js", "utf8");
const publicHtml = fs.readFileSync("cloudflare/public/index.html", "utf8");
const publicCss = fs.readFileSync("cloudflare/public/styles.css", "utf8");
const publicSw = fs.readFileSync("cloudflare/public/sw.js", "utf8");
const worker = fs.readFileSync("cloudflare/worker.js", "utf8");
const layout = fs.readFileSync("dashboard-layout.js", "utf8");
const publicLayout = fs.readFileSync("cloudflare/public/dashboard-layout.js", "utf8");
const vm = require("node:vm");
const pagesWorkflow = fs.readFileSync(".github/workflows/deploy-github-pages.yml", "utf8");

test("legacy NIFTY paper entry creation is explicitly disabled", () => {
  assert.match(script, /const LEGACY_NIFTY_PAPER_ENTRIES_ENABLED = false;/);
  assert.match(script, /if \(LEGACY_NIFTY_PAPER_ENTRIES_ENABLED && result\.action === "PAPER_CANDIDATE"/);
  assert.match(script, /BUY " \+ optionType \+ " • SIGNAL ONLY/);
  assert.match(script, /No paper position, wallet debit or broker order is created\./);
});

test("live paper monitor enforces one global open or pending position without hiding six-index signals", () => {
  const source = fs.readFileSync("multi-index-paper-trading.js", "utf8");
  assert.match(source, /const MAX_OPEN_POSITIONS = 1/);
  assert.match(source, /Object\.keys\(state\.positions\)\.length >= MAX_OPEN_POSITIONS/);
  assert.match(source, /pending\.size >= MAX_OPEN_POSITIONS/);
  assert.match(source, /PAPER ENTRY SKIPPED • ONE POSITION LIMIT/);
});

test("live mode enables read-only paper entries only after the signal engine validates a setup", () => {
  assert.ok(script.includes('MultiIndexPaperTrading?.start?.({ allowNewEntries: true })'));
  assert.ok(!css.includes('#multiIndexPaperPanel,\n#paperJournalPanel{display:none!important}'));
  assert.ok(html.includes('OPTION SIGNAL VALIDATION • CURRENT + NEXT EXPIRY • PAPER-TRADE GATE'));
  assert.ok(html.includes('Paper trades only; no broker orders are sent.'));
  assert.ok(script.includes('fully validated BUY CE / BUY PE signal and a fresh executable option quote'));
});

test("non-rate-limited futures errors fall through to alternate contracts for every index", () => {
  assert.match(worker, /const rateLimited = historicalResponse\.status === 429 \|\| intradayResponse\.status === 429/);
  assert.match(worker, /if \(rateLimited\) \{[\s\S]*?error: "INDEX_FUTURES_UPSTREAM_FAILED"[\s\S]*?\}, 429/);
  assert.ok(worker.includes("Try the next listed future for every index"));
  assert.match(worker, /Try the next listed future for every index[\s\S]*?continue;/);
  assert.ok(!worker.includes('if (indexId !== "BANKEX") {\n              return json({\n                ok: false, provider: "UPSTOX", index: indexId,\n                error: "INDEX_FUTURES_UPSTREAM_FAILED"'));
});

test("selected non-NIFTY indices refresh their own option chain immediately in Live-only mode", () => {
  const start = script.indexOf("function changeIndex(value)");
  const end = script.indexOf("/* BUTTONS */", start);
  assert.ok(start >= 0 && end > start, "index change handler must exist");
  const handler = script.slice(start, end);
  assert.match(handler, /refreshOptionChain\(\);\s*drawChart\(\);\s*return;/);
  assert.doesNotMatch(handler, /activeSide|switchToDemo/);
  assert.doesNotMatch(script, /if \(indexName === "NIFTY" && timeframeMinutes === 5\) refreshOptionChain\(\)/);
});

test("partial option-chain data can render but cannot feed live signals or paper exits", () => {
  assert.match(script, /partial: payload\.partial === true \|\| payload\.upstreamChainStatus === "partial_success"/);
  assert.match(script, /const partialData = available\.some\(item => item\.partial === true\)/);
  assert.match(script, /const expiryCoverageReady = comparedExpiries\.length >= 2 && !partialData/);
  assert.match(script, /optionChainSnapshot = partialData \? null : nextSnapshot/);
  assert.match(script, /if \(partialData\) \{\s*optionChainLiveCells\.clear\(\);/);
});

test("Per-index Signal History classifies every paper exit reason correctly", () => {
  assert.equal(layout, publicLayout, "root and Worker dashboard layouts must be byte-for-byte synchronized");
  const start = layout.indexOf("function signalHistoryExitOutcome(reasonValue) {");
  const end = layout.indexOf("\n  function makeSignalDetailCard(item", start);
  assert.ok(start >= 0 && end > start, "signal history exit formatter must exist");
  const sandbox = {};
  vm.runInNewContext(layout.slice(start, end) +
    "\nglobalThis.signalHistoryExitOutcome = signalHistoryExitOutcome;", sandbox);
  assert.equal(sandbox.signalHistoryExitOutcome("EARLY_EXIT"), "EARLY EXIT");
  assert.equal(sandbox.signalHistoryExitOutcome("UNDERLYING_STOP_LOSS"), "EARLY EXIT");
  assert.equal(sandbox.signalHistoryExitOutcome("TARGET"), "TARGET HIT");
  assert.equal(sandbox.signalHistoryExitOutcome("UNDERLYING_TARGET"), "TARGET HIT");
  assert.equal(sandbox.signalHistoryExitOutcome("STOP_LOSS"), "SL HIT");
  assert.equal(sandbox.signalHistoryExitOutcome("MARKET_CLOSE"), "MARKET CLOSE");
  assert.equal(sandbox.signalHistoryExitOutcome(""), "EXIT RECORDED");
});

test("HTML, service worker and versioned signal assets stay synchronized", () => {
  assert.match(html, /multi-index-option-engine\.js\?v=20261222-13/);
  assert.match(html, /multi-market-scanner\.js\?v=20261224-03/);
  assert.match(html, /multi-index-paper-trading\.js\?v=20261225-05/);
  assert.match(html, /script\.js\?v=20261226-chart-01/);
  assert.match(html, /styles\.css\?v=20261226-chart-01/);
  assert.match(html, /dashboard-layout\.js\?v=20261226-03/);
  assert.match(sw, /ai-trade-darshan-v232/);
  for (const asset of [
    "./multi-index-option-engine.js?v=20261222-13",
    "./market-math.js?v=20261223-01",
    "./multi-market-scanner.js?v=20261224-03",
    "./multi-index-paper-trading.js?v=20261225-05",
    "./chart-engine.js?v=20261226-01",
    "./script.js?v=20261226-chart-01",
    "./styles.css?v=20261226-chart-01",
    "./dashboard-layout.js?v=20261226-03"
  ]) assert.ok(sw.includes(asset), "service worker is missing " + asset);
});

test("Cloudflare public dashboard assets match the root dashboard assets", () => {
  assert.equal(publicScript, script);
  assert.equal(publicHtml, html);
  assert.equal(publicCss, css);
  assert.equal(publicSw, sw);
});


test("Live Signals labels early exits by realized profit, loss or breakeven", () => {
  assert.equal(layout, publicLayout, "root and Worker dashboard layouts must stay byte-for-byte synchronized");
  const start = layout.indexOf("function earlyExitTitle(item) {");
  const end = layout.indexOf("\n  function makeLiveSignalCard(data)", start);
  assert.ok(start >= 0 && end > start, "early exit outcome formatter must exist");
  const source = layout.slice(start, end);
  const sandbox = {};
  vm.runInNewContext(source + "\nglobalThis.earlyExitTitle = earlyExitTitle; globalThis.exitReasonLabel = exitReasonLabel;", sandbox);
  assert.equal(sandbox.earlyExitTitle({ grossPnl: 178.75, points: 2.75 }), "EARLY EXIT • PROFIT");
  assert.equal(sandbox.earlyExitTitle({ grossPnl: -178.75, points: -2.75 }), "EARLY EXIT • LOSS");
  assert.equal(sandbox.earlyExitTitle({ grossPnl: 0, points: 0 }), "EARLY EXIT • BREAKEVEN");
  assert.equal(sandbox.earlyExitTitle({ grossPnl: null, points: 2.75 }), "EARLY EXIT • PROFIT");
  assert.equal(sandbox.earlyExitTitle({ grossPnl: null, points: null }), "EARLY EXIT");
  assert.equal(sandbox.exitReasonLabel({ reason: "EARLY_EXIT" }), "2× 5m REVERSAL");
  assert.equal(sandbox.exitReasonLabel({ reason: "UNDERLYING_STOP_LOSS" }), "UNDERLYING STOP LOSS");
  assert.equal(sandbox.exitReasonLabel({ reason: "UNDERLYING_TARGET" }), "UNDERLYING TARGET");
  assert.equal(sandbox.exitReasonLabel({ reason: "TARGET" }), "OPTION PREMIUM TARGET");
  assert.equal(sandbox.exitReasonLabel({ reason: "STOP_LOSS" }), "OPTION PREMIUM STOP LOSS");
  assert.match(layout, /\["P&L", data\.pnl\]/);
  assert.match(layout, /pnl: event\.pnl/);
  assert.match(layout, /exitReason: event\.exitReason/);
  assert.match(layout, /\["EXIT TRIGGER", data\.exitReason\]/);
});


test("background validation heading stays neutral and legacy browser-active status is non-blocking", () => {
  assert.match(html, /BACKGROUND SIGNAL VALIDATION/);
  assert.doesNotMatch(html, /BACKGROUND SIGNAL VALIDATION • APP CLOSED/);
  assert.match(html, /WAIT • SERVER SCAN REFRESH PENDING/);
  assert.match(sw, /ai-trade-darshan-v232/);
  assert.equal(publicHtml, html, "root and Worker HTML must stay synchronized");
  assert.equal(publicSw, sw, "root and Worker service workers must stay synchronized");
});

test("background validation and raw scanner diagnostics are mounted only on Dashboard", () => {
  assert.ok(layout.includes('move("#multiIndexScannerPanel", "dashboardDiagnosticsMount")'));
  assert.ok(layout.includes('move("#backgroundSignalPanel", "dashboardDiagnosticsMount")'));
  assert.ok(layout.includes('<div id="dashboardDiagnosticsMount"></div>'));
  assert.ok(!layout.includes('<div id="dashboardDiagnosticsMount"></div></details>'),
    "scanner diagnostics must not be nested under Live Signals");
  assert.ok(layout.includes('window.MultiIndexScanner?.renderLatest?.()'),
    "moving the scanner must not disable its diagnostic refresh");
  assert.equal(layout, publicLayout, "root and Worker scanner layout must remain synchronized");
});


test("GitHub Pages upload and deploy use the same unique per-attempt artifact name", () => {
  const uniqueName = "github-pages-${{ github.run_id }}-${{ github.run_attempt }}";
  assert.ok(pagesWorkflow.includes("name: " + uniqueName));
  assert.ok(pagesWorkflow.includes("artifact_name: " + uniqueName));
});


test("background scan RUNNING state takes priority over the previous fresh snapshot", () => {
  const statusStart = html.indexOf("const scanRunning = scanState === \"RUNNING\";");
  const signalStart = html.indexOf("const signals = !scanRunning && fresh");
  assert.ok(statusStart >= 0, "RUNNING must take priority in the status label");
  assert.ok(signalStart > statusStart, "previous snapshot signals must be hidden while a new scan runs");
  const block = html.slice(statusStart, html.indexOf("rowsNode.replaceChildren()", statusStart));
  assert.match(block, /statusNode\.textContent = scanRunning \? waitingStatus/);
  assert.match(html, /td\.textContent = scanRunning\s*\?/);
  assert.match(html, /NEW BACKGROUND SCAN IN PROGRESS • WAIT FOR COMPLETION/);
  assert.match(sw, /ai-trade-darshan-v232/);
  assert.match(html, /sw\.js\?v=20261226-chart-01/);
  assert.equal(publicHtml, html, "root and Worker HTML must stay synchronized");
  assert.equal(publicSw, sw, "root and Worker service workers must stay synchronized");
});
