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

test("legacy NIFTY paper entry creation is explicitly disabled", () => {
  assert.match(script, /const LEGACY_NIFTY_PAPER_ENTRIES_ENABLED = false;/);
  assert.match(script, /if \(LEGACY_NIFTY_PAPER_ENTRIES_ENABLED && result\.action === "PAPER_CANDIDATE"/);
  assert.match(script, /BUY " \+ optionType \+ " • SIGNAL ONLY/);
  assert.match(script, /No paper position, wallet debit or broker order is created\./);
});

test("live mode enables read-only paper entries only after the signal engine validates a setup", () => {
  assert.ok(script.includes('MultiIndexPaperTrading?.start?.({ allowNewEntries: true })'));
  assert.ok(!css.includes('#multiIndexPaperPanel,\n#paperJournalPanel{display:none!important}'));
  assert.ok(html.includes('OPTION SIGNAL VALIDATION • CURRENT + NEXT EXPIRY • PAPER-TRADE GATE'));
  assert.ok(html.includes('Paper trades only; no broker orders are sent.'));
  assert.ok(script.includes('fully validated BUY CE / BUY PE signal and a fresh executable option quote'));
});

test("non-rate-limited futures errors fall through to alternate contracts for every index", () => {
  const start = worker.indexOf('if (!historicalResponse.ok || !intradayResponse.ok');
  const end = worker.indexOf('const historicalCandles =', start);
  assert.ok(start >= 0 && end > start);
  const block = worker.slice(start, end);
  assert.ok(block.includes('if (rateLimited)'));
  assert.ok(block.includes('Try the next listed future for every index'));
  assert.ok(block.includes('continue;'));
  assert.ok(!block.includes('indexId !== "BANKEX"'));
});

test("HTML, service worker and versioned signal assets stay synchronized", () => {
  assert.match(html, /multi-index-option-engine\.js\?v=20261222-13/);
  assert.match(html, /multi-market-scanner\.js\?v=20261223-02/);
  assert.match(html, /multi-index-paper-trading\.js\?v=20261223-01/);
  assert.match(html, /script\.js\?v=20261223-01/);
  assert.match(html, /styles\.css\?v=20261223-01/);
  assert.match(sw, /ai-trade-darshan-v190/);
  for (const asset of [
    "./multi-index-option-engine.js?v=20261222-13",
    "./multi-market-scanner.js?v=20261223-02",
    "./multi-index-paper-trading.js?v=20261223-01",
    "./script.js?v=20261223-01",
    "./styles.css?v=20261223-01"
  ]) assert.ok(sw.includes(asset), "service worker is missing " + asset);
});

test("Cloudflare public dashboard assets match the root dashboard assets", () => {
  assert.equal(publicScript, script);
  assert.equal(publicHtml, html);
  assert.equal(publicCss, css);
  assert.equal(publicSw, sw);
});
