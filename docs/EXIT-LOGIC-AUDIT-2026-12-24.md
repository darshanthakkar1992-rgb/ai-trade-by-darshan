# Exit Logic Audit — 2026-12-24

## Scope
Audit the paper-position exit path for BUY CE and BUY PE. This document records verified code behavior and the proposed test-first direction. It does not change live signal thresholds, paper position sizing, SL/target calculations, or order execution.

## Verified current behavior

### Option premium exits
- Entry premium is the executable option ASK.
- The monitor checks the latest fresh executable option BID.
- Premium SL is currently fixed at 20% below entry.
- Premium TARGET is currently derived as 1.5R of that fixed premium risk, i.e. 30% above entry.
- Exact premium STOP_LOSS and TARGET checks take priority inside the premium exit evaluator.

### Underlying exits
- Completed 5-minute underlying candles are replayed in timestamp order.
- Candles that began before entry are excluded.
- Underlying stop/target can set a pending exit before the option premium reaches its own SL/target.
- When the pending reason is set, the next fresh executable option BID is used to close the option.

### Early reversal
- A reversal vote is currently formed from six checks: adverse candle colour, close vs EMA9, EMA9 vs EMA20, close vs VWAP, RSI threshold, and MACD histogram sign.
- EARLY_EXIT requires at least four adverse checks on two consecutive completed 5-minute candles.
- The paper monitor currently supplies EMA9, EMA20, RSI and MACD, but does not supply VWAP to this evaluator. Therefore the current effective maximum is five votes, while the threshold remains four.
- A single adverse candle does not close the position; a candle that does not meet the vote threshold resets the consecutive adverse count.

## Important correction
The missing VWAP input does not make EARLY_EXIT impossible: four of the remaining five checks can still confirm reversal. It does mean the implementation is not truly evaluating all six advertised checks. The new regression tests in this branch lock down the intended two-candle confirmation behavior and normal-pullback HOLD behavior for both CE and PE directions.

## Proposed policy for the next implementation phase
1. A small pullback alone must not cause EARLY_EXIT.
2. EARLY_EXIT requires a sustained, confirmed reversal on completed candles; evaluate the same rule symmetrically for CE and PE.
3. Premium SL remains a separate option-premium safety boundary. Do not rename an underlying-triggered exit as SL HIT.
4. Replace the fixed +30% premium target only after a tested market-to-option projection is defined. The target should be derived from the underlying's validated market-structure target and the selected option's fresh Greeks (at minimum delta, with gamma where its units and availability are verified). If the projection is unavailable, stale, or inconsistent, do not silently fall back to an invented target.
5. Preserve a separate emergency underlying-risk exit; a confirmed structural invalidation must not be ignored merely to wait for the option target.
6. Record the exact trigger, underlying candle timestamp/levels, option BID, and relevant Greeks at close so paper-trade outcomes can be audited.

## Why dynamic target code is not changed in this audit commit
The selected contract carries Greeks as optional data, and the current paper position discards those fields. Before calculating a premium target from delta/gamma, the units, sign conventions, freshness, and fallback behavior must be validated against the actual Upstox payload. A simplistic delta-only conversion could create a misleading target. The target projection therefore needs dedicated pure-function tests and data-contract validation before it is enabled.

## Regression coverage added
- Normal pullback while the bearish thesis remains intact => HOLD.
- One adverse candle => HOLD; two consecutive confirmed adverse candles => EARLY_EXIT.
- A non-adverse candle resets reversal confirmation.
- The same confirmed-reversal behavior applies symmetrically to bullish positions.
