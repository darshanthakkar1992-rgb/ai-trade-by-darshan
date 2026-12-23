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

test("legacy NIFTY paper entry creation is explicitly disabled", () => {
  assert.match(script, /const LEGACY_NIFTY_PAPER_ENTRIES_ENABLED = false;/);
  assert.match(script, /if \(LEGACY_NIFTY_PAPER_ENTRIES_ENABLED && result\.action === "PAPER_CANDIDATE"/);
  assert.match(script, /BUY " \+ optionType \+ " • SIGNAL ONLY/);
  assert.match(script, /No paper position, wallet debit or broker order is created\./);
});

test("paper wallet and paper journal panels stay hidden during live validation", () => {
  assert.match(css, /#multiIndexPaperPanel,[\s\S]*?#paperJournalPanel\{display:none!important\}/);
  assert.match(html, /OPTION SIGNAL VALIDATION[^<]*DISPLAY ONLY/);
  assert.doesNotMatch(html, /Option BUY signals are experimental and paper-only/);
});

test("HTML, service worker and versioned signal assets stay synchronized", () => {
  assert.match(html, /multi-index-option-engine\.js\?v=20261222-13/);
  assert.match(html, /multi-market-scanner\.js\?v=20261223-01/);
  assert.match(html, /multi-index-paper-trading\.js\?v=20261223-01/);
  assert.match(html, /script\.js\?v=20261222-15/);
  assert.match(html, /styles\.css\?v=20261222-14/);
  assert.match(sw, /ai-trade-darshan-v188/);
  for (const asset of [
    "./multi-index-option-engine.js?v=20261222-13",
    "./multi-market-scanner.js?v=20261223-01",
    "./multi-index-paper-trading.js?v=20261223-01",
    "./script.js?v=20261222-15",
    "./styles.css?v=20261222-14"
  ]) assert.ok(sw.includes(asset), "service worker is missing " + asset);
});

test("Cloudflare public dashboard assets match the root dashboard assets", () => {
  assert.equal(publicScript, script);
  assert.equal(publicHtml, html);
  assert.equal(publicCss, css);
  assert.equal(publicSw, sw);
});
