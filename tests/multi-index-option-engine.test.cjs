"use strict";

const assert = require("node:assert/strict");
require("../market-math.js");
require("../multi-index-price-action.js");
require("../multi-index-option-engine.js");

const now = Date.now();
const expiry = new Date(now + 7 * 86400000).toISOString().slice(0, 10);
function makeChain(side = "BULLISH", expiryDate = expiry) {
  const data = Array.from({ length: 9 }, (_, i) => {
    const callOi = (side === "BEARISH" ? 1500 : 1000) + i * 10;
    const putOi = (side === "BULLISH" ? 1500 : 1000) + i * 10;
    const callChange = side === "BEARISH" ? 200 : 50;
    const putChange = side === "BULLISH" ? 200 : 50;
    return {
      expiry: expiryDate, strikePrice: 25000 + i * 100, underlyingSpotPrice: 25400,
      call: { instrumentKey: "CE" + i, lotSize: 50, ltp: 100, bidPrice: 99, askPrice: 101,
        bidQty: 100, askQty: 100, volume: 50000, oi: callOi,
        previousOi: callOi - callChange, delta: 0.5, theta: -2, gamma: 0.01, vega: 0.2, iv: 15 },
      put: { instrumentKey: "PE" + i, lotSize: 50, ltp: 100, bidPrice: 99, askPrice: 101,
        bidQty: 100, askQty: 100, volume: 50000, oi: putOi,
        previousOi: putOi - putChange, delta: -0.5, theta: -2, gamma: 0.01, vega: 0.2, iv: 15 }
    };
  });
  return { expiry: expiryDate, expectedSpot: 25400, receivedAt: new Date(now).toISOString(), data };
}

const bullishChain = makeChain("BULLISH");
const nextExpiry = new Date(now + 14 * 86400000).toISOString().slice(0, 10);
const bullishNextChain = makeChain("BULLISH", nextExpiry);
const bullishBreadth = {
  valid: true, mode: "WEIGHTED_CONSTITUENT", status: "BULLISH BREADTH CONFIRM",
  totalWeight: 100, constituentCount: 10, index: "NIFTY", exchange: "NSE",
  source: "NSE_OFFICIAL_CONSTITUENT_FILE",
  weightSource: "NSE_INDICES_MONTHLY_REPORT_WEIGHTAGE",
  weightAsOf: new Date().toISOString(),
  receivedAt: new Date().toISOString()
};
const unweightedBreadth = {
  valid: true, mode: "UNWEIGHTED_ADVANCE_DECLINE", status: "BULLISH ADVANCE/DECLINE BREADTH",
  index: "NIFTY", exchange: "NSE", source: "NSE_OFFICIAL_CONSTITUENT_FILE", receivedAt: new Date().toISOString()
};
const bearishBreadth = {
  valid: true, mode: "WEIGHTED_CONSTITUENT", status: "BEARISH BREADTH CONFIRM",
  totalWeight: 100, constituentCount: 10, index: "NIFTY", exchange: "NSE",
  source: "NSE_OFFICIAL_CONSTITUENT_FILE",
  weightSource: "NSE_INDICES_MONTHLY_REPORT_WEIGHTAGE",
  weightAsOf: new Date().toISOString(),
  receivedAt: new Date().toISOString()
};
// Keep the deterministic fixture clock aligned with its quote timestamp.
const fixtureNow = Date.parse(bullishBreadth.receivedAt);
const realDateNow = Date.now;
Date.now = () => fixtureNow;
const bullish = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  breadth: bullishBreadth,
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bullishChain, bullishNextChain]
});
assert.equal(bullish.action, "PRELIMINARY_CANDIDATE", JSON.stringify(bullish));
assert.equal(bullish.optionType, "CE");
assert.equal(bullish.contract.optionType, "CE");
assert.equal(bullish.contract.greeksReceivedAt, bullishChain.receivedAt);
assert.equal(bullish.contract.greeksSpot, 25400);
assert.equal(bullish.contract.targetGreeksAvailable, true);
assert.equal(bullish.underlyingPlan.rewardRisk, 1.5);
assert.equal(bullish.underlyingPlan.stopLoss, 25350);

const oiDiagnosticFixture = makeChain("BEARISH");
oiDiagnosticFixture.data = oiDiagnosticFixture.data.map((row, index) => {
  if (index === 0) return { ...row, call: { ...row.call, previousOi: 0 } };
  if (index === 1) return { ...row, put: { ...row.put, oi: 0 } };
  if (index >= 2 && index <= 4) {
    return { ...row, call: { ...row.call, oi: 0, previousOi: 0 } };
  }
  return row;
});
const oiDiagnostics = globalThis.MultiIndexOptionEngine.summarizeChain(oiDiagnosticFixture, fixtureNow);
assert.equal(oiDiagnostics.reason, "CHANGE_IN_OI_DATA_NOT_READY");
assert.equal(oiDiagnostics.requiredOiRows, 5);
assert.equal(oiDiagnostics.currentOnlyRows, 1);
assert.equal(oiDiagnostics.previousOnlyRows, 1);

const staleOptionChain = {
  ...bullishChain, receivedAt: new Date(fixtureNow - 121000).toISOString()
};
assert.equal(
  globalThis.MultiIndexOptionEngine.summarizeChain(staleOptionChain).reason,
  "OPTION_CHAIN_STALE_OR_UNVERIFIED"
);
const staleFutures = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  breadth: bullishBreadth,
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow - 121000).toISOString(),
  spot: 25400,
  chains: [bullishChain, bullishNextChain]
});
assert.equal(staleFutures.action, "WAIT");
assert.equal(staleFutures.reason, "FUTURES_CONFIRMATION_STALE_OR_UNVERIFIED");


const oneExpiryOnly = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  breadth: bullishBreadth,
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bullishChain]
});
assert.equal(oneExpiryOnly.action, "WAIT");
assert.equal(oneExpiryOnly.reason, "TWO_DISTINCT_OPTION_EXPIRIES_REQUIRED");

const staleTimeframeEntry = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  breadth: bullishBreadth,
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25750, entry: 25800, stopLoss: 25700, target: 25950, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bullishChain, bullishNextChain]
});
assert.equal(staleTimeframeEntry.action, "WAIT");
assert.equal(staleTimeframeEntry.reason, "PRICE_ACTION_ENTRY_TOO_FAR_FROM_LIVE_SPOT");

const bearishChain = makeChain("BEARISH");
const bearishNextChain = makeChain("BEARISH", nextExpiry);
const bearish = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BEARISH BIAS", index: "NIFTY" },
  breadth: bearishBreadth,
  futuresStatus: "BEARISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400,
  priceAction: { valid: true, side: "BEARISH", level: 25380, entry: 25350, stopLoss: 25450, target: 25200, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bearishChain, bearishNextChain]
});
assert.equal(bearish.action, "PRELIMINARY_CANDIDATE", JSON.stringify(bearish));
assert.equal(bearish.optionType, "PE");
assert.equal(bearish.contract.optionType, "PE");
assert.equal(bearish.underlyingPlan.rewardRisk, 1.5);

// A bullish current expiry and bearish next expiry must lock the signal.
const conflictingExpiries = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  breadth: bullishBreadth,
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bullishChain, bearishNextChain]
});
assert.equal(conflictingExpiries.action, "WAIT");
assert.equal(conflictingExpiries.reason, "OPTION_EXPIRIES_DIRECTION_CONFLICT");

// One directional expiry plus one neutral expiry is usable only when at least
// one independent confirmation (VWAP volume or weighted breadth) also agrees.
const neutralNextChain = {
  ...bullishNextChain,
  data: bullishNextChain.data.map(row => ({
    ...row,
    call: { ...row.call, oi: 1200, previousOi: 1000 },
    put: { ...row.put, oi: 1200, previousOi: 1000 }
  }))
};
const oneDirectionalExpiry = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  breadth: bullishBreadth,
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bullishChain, neutralNextChain]
});
assert.equal(oneDirectionalExpiry.action, "PRELIMINARY_CANDIDATE", JSON.stringify(oneDirectionalExpiry));
assert.equal(oneDirectionalExpiry.confirmationScore, 3);

const mixedWeightedBreadth = {
  ...bullishBreadth, status: "MIXED / NO BREADTH CONFIRMATION"
};
const twoExpiryWithSoftConfirmations = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  breadth: mixedWeightedBreadth,
  futuresStatus: "BULLISH VWAP CONFIRM • VOLUME BELOW AVERAGE",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bullishChain, bullishNextChain]
});
assert.equal(twoExpiryWithSoftConfirmations.action, "PRELIMINARY_CANDIDATE", JSON.stringify(twoExpiryWithSoftConfirmations));
assert.equal(twoExpiryWithSoftConfirmations.confirmationScore, 2);

const oneExpiryOnlyWeakConfirmations = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  breadth: mixedWeightedBreadth,
  futuresStatus: "BULLISH VWAP CONFIRM • VOLUME BELOW AVERAGE",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bullishChain, neutralNextChain]
});
assert.equal(oneExpiryOnlyWeakConfirmations.action, "WAIT");
assert.match(oneExpiryOnlyWeakConfirmations.reason, /INSUFFICIENT_INDEPENDENT_CONFIRMATIONS • 1\/4/);

const opposingWeightedBreadth = {
  ...bullishBreadth, status: "BEARISH BREADTH CONFIRM"
};
const hardOpposingBreadth = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  breadth: opposingWeightedBreadth,
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bullishChain, bullishNextChain]
});
assert.equal(hardOpposingBreadth.action, "WAIT");
assert.equal(hardOpposingBreadth.reason, "WEIGHTED_BREADTH_OPPOSES_TECHNICAL_BIAS");

// BSE membership-only breadth is visible as context but cannot pass the heavyweight gate.
const bseUnweightedBreadth = {
  valid: true, mode: "UNWEIGHTED_ADVANCE_DECLINE",
  status: "BULLISH ADVANCE/DECLINE BREADTH",
  index: "SENSEX", exchange: "BSE",
  source: "BSE_OFFICIAL_CONSTITUENT_API",
  receivedAt: new Date(fixtureNow).toISOString()
};
const bseWeightGate = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "SENSEX" },
  breadth: bseUnweightedBreadth,
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bullishChain, bullishNextChain]
});
assert.equal(bseWeightGate.action, "WAIT");
assert.equal(bseWeightGate.reason, "BSE_OFFICIAL_WEIGHTED_COMPONENTS_NOT_CONFIGURED");


// Every NSE index with its own correctly identified NSE weighted breadth can pass the shared gate.
for (const index of ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"]) {
  const result = globalThis.MultiIndexOptionEngine.evaluate({
    technical: { status: "BULLISH BIAS", index },
    breadth: { ...bullishBreadth, index, exchange: "NSE" },
    futuresStatus: "BULLISH VWAP CONFIRM",
    futuresReceivedAt: new Date(fixtureNow).toISOString(),
    spot: 25400,
    priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
    chains: [bullishChain, bullishNextChain]
  });
  assert.equal(result.action, "PRELIMINARY_CANDIDATE", index + ": " + JSON.stringify(result));
}

// A cross-exchange breadth payload must never confirm an index from the other exchange.
for (const mismatch of [
  {
    index: "NIFTY", exchange: "BSE", source: "BSE_OFFICIAL_CONSTITUENT_API",
    weightSource: "BSE_OFFICIAL_INDEX_COMPONENT_WEIGHTS"
  },
  {
    index: "SENSEX", exchange: "NSE", source: "NSE_OFFICIAL_CONSTITUENT_FILE",
    weightSource: "NSE_INDICES_MONTHLY_REPORT_WEIGHTAGE"
  },
  {
    index: "BANKEX", exchange: "NSE", source: "NSE_OFFICIAL_CONSTITUENT_FILE",
    weightSource: "NSE_INDICES_MONTHLY_REPORT_WEIGHTAGE"
  }
]) {
  const result = globalThis.MultiIndexOptionEngine.evaluate({
    technical: { status: "BULLISH BIAS", index: mismatch.index },
    breadth: {
      ...bullishBreadth,
      index: mismatch.index,
      exchange: mismatch.exchange,
      source: mismatch.source,
      weightSource: mismatch.weightSource
    },
    futuresStatus: "BULLISH VWAP CONFIRM",
    futuresReceivedAt: new Date(fixtureNow).toISOString(),
    spot: 25400,
    priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
    chains: [bullishChain, bullishNextChain]
  });
  assert.equal(result.action, "WAIT", mismatch.index + ": " + JSON.stringify(result));
  assert.equal(result.reason, "INDEX_EXCHANGE_OR_IDENTITY_MISMATCH");
}

// A different index ID on an otherwise valid NSE payload is also rejected.
const wrongIndexIdentity = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "FINNIFTY" },
  breadth: { ...bullishBreadth, index: "NIFTY", exchange: "NSE" },
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bullishChain, bullishNextChain]
});
assert.equal(wrongIndexIdentity.action, "WAIT");
assert.equal(wrongIndexIdentity.reason, "INDEX_EXCHANGE_OR_IDENTITY_MISMATCH");

// Both expiries pointing opposite to the technical bias cannot create a candidate.
const opposingExpiries = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  breadth: bullishBreadth,
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bearishChain, bearishNextChain]
});
assert.equal(opposingExpiries.action, "WAIT");
assert.equal(opposingExpiries.reason, "OPTION_EXPIRY_CONFLICTS_WITH_TECHNICAL_BIAS");

// Official-source provenance is mandatory even when direction and total weight look valid.
const unverifiedWeightSource = {
  ...bullishBreadth, weightSource: "UNVERIFIED_SOURCE"
};
assert.equal(globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  breadth: unverifiedWeightSource,
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(), spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bullishChain, bullishNextChain]
}).action, "WAIT");

const staleWeightSource = {
  ...bullishBreadth, weightAsOf: new Date(fixtureNow - 46 * 86400000).toISOString()
};
assert.equal(globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  breadth: staleWeightSource,
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(), spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bullishChain, bullishNextChain]
}).action, "WAIT");


const unweightedPass = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  breadth: unweightedBreadth,
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bullishChain, bullishNextChain]
});
assert.equal(unweightedPass.action, "WAIT", JSON.stringify(unweightedPass));
assert.equal(unweightedPass.reason, "NSE_OFFICIAL_WEIGHTED_COMPONENTS_NOT_CONFIGURED");
const oppositeUnweighted = { ...unweightedBreadth, status: "BEARISH ADVANCE/DECLINE BREADTH" };
assert.equal(globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" }, breadth: oppositeUnweighted,
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(), spot: 25400,
  priceAction: { valid: true, side: "BULLISH", entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bullishChain, bullishNextChain]
}).action, "WAIT");

const noBreadth = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(), spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [bullishChain, bullishNextChain]
});
assert.equal(noBreadth.action, "WAIT");
assert.equal(noBreadth.reason, "OFFICIAL_CONSTITUENT_BREADTH_MISSING_STALE_OR_CONFLICTING");

const noFuture = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS" }, breadth: bullishBreadth, futuresStatus: "FUTURES DATA NOT READY",
  spot: 25400, chains: [bullishChain, bullishNextChain]
});
assert.equal(noFuture.action, "WAIT");
assert.equal(noFuture.reason, "FUTURES_CONFIRMATION_MISSING_OR_CONFLICTING");

const noRetest = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS" }, breadth: bullishBreadth, futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400, priceAction: { valid: false, reason: "BREAKOUT_RETEST_CONFIRMATION_PENDING" },
  chains: [bullishChain, bullishNextChain]
});
assert.equal(noRetest.action, "WAIT");
assert.equal(noRetest.reason, "BREAKOUT_RETEST_CONFIRMATION_PENDING");

const noRiskPlan = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS" }, breadth: bullishBreadth, futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400, priceAction: { valid: false, side: "BULLISH", level: 25420, reason: "PRICE_RISK_OUTSIDE_LIMIT" }, chains: [bullishChain, bullishNextChain]
});
assert.equal(noRiskPlan.action, "WAIT");
assert.equal(noRiskPlan.reason, "PRICE_RISK_OUTSIDE_LIMIT");

const excessiveRisk = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS" }, breadth: bullishBreadth, futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(), spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25000,
    target: 26125, riskPct: 1.77, rewardRisk: 1.5 }, chains: [bullishChain, bullishNextChain]
});
assert.equal(excessiveRisk.action, "WAIT");
assert.equal(excessiveRisk.reason, "PRICE_RISK_LIMIT_EXCEEDED_OR_PLAN_INVALID");

const weakReward = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS" }, breadth: bullishBreadth, futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(), spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350,
    target: 25500, riskPct: 0.39, rewardRisk: 0.5 }, chains: [bullishChain, bullishNextChain]
});
assert.equal(weakReward.action, "WAIT");

const mismatch = { ...bullishChain, expectedSpot: 26000 };
assert.equal(globalThis.MultiIndexOptionEngine.summarizeChain(mismatch).valid, false);

const mixedExpiry = { ...bullishChain, data: bullishChain.data.map((row, i) =>
  i ? { ...row, expiry: "2027-01-01" } : row) };
assert.equal(globalThis.MultiIndexOptionEngine.summarizeChain(mixedExpiry).reason, "OPTION_EXPIRY_MISMATCH");

const missingOi = { ...bullishChain, data: bullishChain.data.map((row, i) =>
  i < 5 ? { ...row, call: { ...row.call, previousOi: 0 } } : row) };
const missingOiSummary = globalThis.MultiIndexOptionEngine.summarizeChain(missingOi);
assert.equal(missingOiSummary.reason, "CHANGE_IN_OI_DATA_NOT_READY");
assert.equal(missingOiSummary.rowCount, bullishChain.data.length);
assert.equal(missingOiSummary.requiredOiRows, Math.ceil(bullishChain.data.length * 0.5));
assert.equal(missingOiSummary.oiRows, bullishChain.data.length - 5);
assert.equal(missingOiSummary.currentOiRows, bullishChain.data.length);
assert.equal(missingOiSummary.previousOiRows, bullishChain.data.length - 5);
const missingOiNext = { ...bullishNextChain, data: bullishNextChain.data.map((row, i) =>
  i < 5 ? { ...row, put: { ...row.put, previousOi: 0 } } : row) };
const chainReadinessDiagnostic = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  breadth: bullishBreadth,
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450,
    stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [missingOi, missingOiNext]
});
assert.equal(chainReadinessDiagnostic.action, "WAIT");
assert.match(chainReadinessDiagnostic.reason, /CHANGE_IN_OI_DATA_NOT_READY/,
  "the option engine must expose why the otherwise returned chains are not valid");
assert.match(chainReadinessDiagnostic.reason, /FULL 4\/9 \(MIN 5\) • CURRENT 9\/9 • PREVIOUS 4\/9/,
  "diagnostics must distinguish current OI from previous OI completeness");
assert.match(chainReadinessDiagnostic.reason, /FULL 4\/9 \(MIN 5\) • CURRENT 9\/9 • PREVIOUS 4\/9/,
  "the second expiry must report its own OI coverage");


Date.now = realDateNow;
console.log("Multi-index option engine tests passed.");


const noOfficialLotSizeChain = makeChain("BULLISH");
noOfficialLotSizeChain.data = noOfficialLotSizeChain.data.map(row => ({
  ...row, call: { ...row.call, lotSize: null }, put: { ...row.put, lotSize: null }
}));
const lotSizeMissing = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS", index: "NIFTY" },
  breadth: bullishBreadth,
  futuresStatus: "BULLISH VWAP CONFIRM",
  futuresReceivedAt: new Date(fixtureNow).toISOString(),
  spot: 25400,
  priceAction: { valid: true, side: "BULLISH", level: 25420, entry: 25450, stopLoss: 25350, target: 25600, riskPct: 0.39, rewardRisk: 1.5 },
  chains: [noOfficialLotSizeChain, { ...bullishNextChain, data: bullishNextChain.data.map(row => ({
    ...row, call: { ...row.call, lotSize: null }, put: { ...row.put, lotSize: null }
  })) }]
});
assert.equal(lotSizeMissing.action, "WAIT");
assert.equal(lotSizeMissing.reason, "OFFICIAL_OPTION_LOT_SIZE_NOT_READY");
