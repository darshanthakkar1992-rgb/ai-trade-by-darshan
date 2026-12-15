"use strict";

const assert = require("node:assert/strict");
require("../market-math.js");
require("../multi-index-option-engine.js");

const now = Date.now();
const expiry = new Date(now + 7 * 86400000).toISOString().slice(0, 10);
function chain(pcrSide = "BULLISH") {
  const data = Array.from({ length: 9 }, (_, i) => {
    const strikePrice = 25000 + i * 100;
    const callOi = 1000 + i * 10;
    const putOi = 1500 + i * 10;
    return {
      expiry, strikePrice, underlyingSpotPrice: 25400,
      call: { instrumentKey: "CE" + i, ltp: 100, bidPrice: 99, askPrice: 101,
        bidQty: 100, askQty: 100, volume: 50000, oi: callOi,
        previousOi: callOi - (chainSide === "BEARISH" ? 200 : 50),
        delta: 0.5, theta: -2, gamma: 0.01, vega: 0.2, iv: 15 },
      put: { instrumentKey: "PE" + i, ltp: 100, bidPrice: 99, askPrice: 101,
        bidQty: 100, askQty: 100, volume: 50000, oi: putOi,
        previousOi: putOi - (chainSide === "BULLISH" ? 200 : 50),
        delta: -0.5, theta: -2, gamma: 0.01, vega: 0.2, iv: 15 }
    };
  });
  return { expiry, expectedSpot: 25400, data };
}
const chainSide = "BULLISH";
const validChain = chain(chainSide);
const bullish = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS" },
  futuresStatus: "BULLISH VWAP CONFIRM",
  spot: 25400,
  chains: [validChain]
});
assert.equal(bullish.action, "PAPER_CANDIDATE", JSON.stringify(bullish));
assert.equal(bullish.optionType, "CE");
assert.equal(bullish.contract.optionType, "CE");

const noFuture = globalThis.MultiIndexOptionEngine.evaluate({
  technical: { status: "BULLISH BIAS" }, futuresStatus: "FUTURES DATA NOT READY",
  spot: 25400, chains: [validChain]
});
assert.equal(noFuture.action, "WAIT");
assert.equal(noFuture.reason, "FUTURES_CONFIRMATION_MISSING_OR_CONFLICTING");

const mismatch = { ...validChain, expectedSpot: 26000 };
assert.equal(globalThis.MultiIndexOptionEngine.summarizeChain(mismatch).valid, false);

const mixedExpiry = { ...validChain, data: validChain.data.map((row, i) =>
  i ? { ...row, expiry: "2027-01-01" } : row) };
assert.equal(globalThis.MultiIndexOptionEngine.summarizeChain(mixedExpiry).reason, "OPTION_EXPIRY_MISMATCH");

console.log("Multi-index option engine tests passed.");
