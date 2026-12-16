"use strict";

const assert = require("node:assert/strict");
require("../multi-index-breadth.js");

const now = Date.now();
function snapshot(direction = "UP") {
  const constituents = Array.from({ length: 10 }, (_, i) => ({
    symbol: "S" + i, instrumentKey: "NSE_EQ|KEY" + i, weight: 10
  }));
  const quotes = constituents.map((member, i) => ({
    symbol: member.symbol, instrumentKey: member.instrumentKey,
    previousClose: 100, lastPrice: direction === "UP" ? 101 : direction === "DOWN" ? 99 : 100
  }));
  return {
    index: "NIFTY", exchange: "NSE", source: "NSE_OFFICIAL_CONSTITUENT_FILE",
    weightSource: "NSE_INDICES_MONTHLY_REPORT_WEIGHTAGE",
    weightAsOf: new Date(now - 86400000).toISOString(),
    asOf: new Date(now - 86400000).toISOString(),
    receivedAt: new Date(now).toISOString(), constituents, quotes
  };
}

const bullish = globalThis.MultiIndexBreadth.evaluate(snapshot("UP"), now);
assert.equal(bullish.valid, true);
assert.equal(bullish.status, "BULLISH BREADTH CONFIRM");
assert.equal(bullish.advancers, 10);
assert.equal(bullish.constituentCount, 10);

const bearish = globalThis.MultiIndexBreadth.evaluate(snapshot("DOWN"), now);
assert.equal(bearish.status, "BEARISH BREADTH CONFIRM");
assert.equal(bearish.decliners, 10);

const unverified = snapshot();
unverified.source = "THIRD_PARTY_SOURCE";
assert.equal(globalThis.MultiIndexBreadth.evaluate(unverified, now).reason, "UNVERIFIED_EXCHANGE_SOURCE");

const wrongWeightSource = snapshot();
wrongWeightSource.weightSource = "NSE_DATA_INTELLIGENCE_COMPONENT_STOCKS";
assert.equal(globalThis.MultiIndexBreadth.evaluate(wrongWeightSource, now).reason, "UNVERIFIED_WEIGHT_SOURCE");

const stale = snapshot();
stale.asOf = new Date(now - 60 * 86400000).toISOString();
assert.equal(globalThis.MultiIndexBreadth.evaluate(stale, now).reason, "CONSTITUENT_FILE_STALE_OR_INVALID");

const staleQuotes = snapshot();
staleQuotes.receivedAt = new Date(now - 120000).toISOString();
assert.equal(globalThis.MultiIndexBreadth.evaluate(staleQuotes, now).reason, "QUOTE_SNAPSHOT_STALE_OR_INVALID");

const wrongWeights = snapshot();
wrongWeights.constituents[0].weight = 1;
assert.equal(globalThis.MultiIndexBreadth.evaluate(wrongWeights, now).reason, "WEIGHTS_DO_NOT_SUM_TO_100");

const missing = snapshot();
missing.quotes.pop();
assert.equal(globalThis.MultiIndexBreadth.evaluate(missing, now).reason, "INCOMPLETE_CONSTITUENT_QUOTES");

const mismatch = snapshot();
mismatch.quotes[0].instrumentKey = "WRONG_KEY";
assert.equal(globalThis.MultiIndexBreadth.evaluate(mismatch, now).reason, "INSTRUMENT_KEY_MISMATCH");

const partialBreadth = snapshot();
partialBreadth.quotes.forEach((quote, i) => { quote.lastPrice = i < 5 ? 101 : 99; });
assert.equal(globalThis.MultiIndexBreadth.evaluate(partialBreadth, now).status, "MIXED / NO BREADTH CONFIRMATION");


const membershipOnly = snapshot("UP");
membershipOnly.constituents.forEach(member => { delete member.weight; });
const adBull = globalThis.MultiIndexBreadth.evaluateAdvanceDecline(membershipOnly, now);
assert.equal(adBull.valid, true);
assert.equal(adBull.status, "BULLISH ADVANCE/DECLINE BREADTH");
assert.equal(adBull.mode, "UNWEIGHTED_ADVANCE_DECLINE");
assert.match(adBull.label, /NOT HEAVYWEIGHT CONFIRMATION/);
assert.equal(Object.hasOwn(adBull, "weightedChangePct"), false);

const adBear = snapshot("DOWN");
adBear.constituents.forEach(member => { delete member.weight; });
assert.equal(globalThis.MultiIndexBreadth.evaluateAdvanceDecline(adBear, now).status, "BEARISH ADVANCE/DECLINE BREADTH");

const adMissingWeight = snapshot("UP");
adMissingWeight.constituents.forEach(member => { delete member.weight; });
assert.equal(globalThis.MultiIndexBreadth.evaluate(adMissingWeight, now).reason, "INVALID_OR_DUPLICATE_CONSTITUENT");

const adWrongKey = snapshot("UP");
adWrongKey.constituents.forEach(member => { delete member.weight; });
adWrongKey.quotes[0].instrumentKey = "BAD";
assert.equal(globalThis.MultiIndexBreadth.evaluateAdvanceDecline(adWrongKey, now).reason, "INSTRUMENT_KEY_MISMATCH");

const adStale = snapshot("UP");
adStale.constituents.forEach(member => { delete member.weight; });
adStale.receivedAt = new Date(now - 120000).toISOString();
assert.equal(globalThis.MultiIndexBreadth.evaluateAdvanceDecline(adStale, now).reason, "QUOTE_SNAPSHOT_STALE_OR_INVALID");

console.log("Multi-index breadth tests passed.");
