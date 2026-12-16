# AI TRADE BY DARSHAN

Read-only NIFTY market-data dashboard using Upstox Analytics through a Cloudflare Worker proxy.

## Live data scope
- NIFTY 50 Spot 5-minute candles are fetched from Upstox historical + intraday candle APIs.
- Upstox Market Data Feed V3 WebSocket supplies live NIFTY Spot LTP ticks. The in-progress 5-minute bar is explicitly provisional; official candle history remains the OHLC source of truth.
- LTP polling is a fallback when the WebSocket is not connected.
- Nearest unexpired NIFTY Futures candles provide derivative traded volume. Futures are not treated as the NIFTY Spot price.
- A Spot-equivalent VWAP is shown only as an estimate: Futures typical-price candle VWAP adjusted by the latest completed matching Futures-minus-Spot candle basis. It is not tick-by-tick exchange VWAP.
- NIFTY option-chain snapshots provide strike-wise CE/PE OI, previous OI, volume, LTP and a PCR calculated from the returned strike rows. Nearby OI maxima are reference levels, not guaranteed support/resistance.
- Live data is restricted to NIFTY 5-minute. Other indices/timeframes are not connected.

## Data-quality safeguards
- Live Spot candles, Futures candles, option-chain snapshots and WebSocket ticks are checked for timestamps/freshness.
- Delayed WebSocket ticks are rejected while the market is open.
- Duplicate candle timestamps are removed and OHLC consistency is checked.
- A provisional WebSocket bar never replaces an older completed official candle.
- Futures volume comparison uses completed candles only; insufficient history or misaligned Spot/Futures candles makes volume/VWAP unavailable.
- Failed/stale option-chain refreshes clear old displayed values rather than leaving them looking live.
- EMA, Wilder RSI, MACD and Wilder ADX calculations are isolated in `market-math.js` and covered by automated Node unit tests.

## Signal and execution safety
- Experimental paper candidates are evaluated only when completed NIFTY Spot candles, Futures-derived volume/VWAP estimate, option-chain OI/PCR and all ten heavyweight quotes pass freshness and consistency gates, with trend, breakout/retest, confirmation and risk filters aligned.
- The strategy is still under validation; paper results are not evidence of profitability and must be reviewed over time. The dashboard can return WAIT / NO ENTRY whenever confirmations are missing or conflict.
- Paper exits are evaluated on completed 5-minute candles. Same-candle target/stop ambiguity is resolved conservatively in favor of stop-loss; early exit requires repeated reversal confirmation.
- Closed paper trades are recorded in a local browser journal with underlying NIFTY index-point results, win rate and counts. This journal is not synced across devices and does not model option premium, brokerage, taxes, slippage or account-level returns.
- No broker orders are placed. The Cloudflare Worker is read-only and returns `ordersEnabled: false`.
- Demo mode is synthetic educational data and must never be interpreted as live market data or a trading recommendation.

## Endpoints
- `GET /health` — Worker health and token configuration status.
- `GET /api/ltp?instrument_key=...` — read-only LTP proxy.
- `GET /api/candles?instrument_key=NSE_INDEX%7CNifty%2050&interval=5` — read-only NIFTY Spot candles.
- `GET /api/nifty-future-candles?interval=5` — nearest NIFTY Futures candles with traded volume.
- `GET /api/option-chain?underlying=NIFTY&expiry=current_week` — current-week NIFTY option-chain snapshot.
- `GET /api/market-feed/authorize` — one-time WebSocket authorization URL; never share it.

## Official weighted constituent breadth
The scanner accepts heavyweight breadth only when the Worker returns `mode: "WEIGHTED_CONSTITUENT"` with verified source provenance, a fresh weight as-of date, an exact match to official constituent membership, complete fresh Upstox quotes, and weights summing to 100% (±0.5%). Membership-only advance/decline remains monitoring data and cannot unlock CE/PE candidates.

The Worker supports an optional Cloudflare Worker variable named `OFFICIAL_INDEX_WEIGHTS_JSON`. Populate it only from an authorized exchange-published export; do not estimate, scrape unofficial sites, or hardcode sample weights. Expected shape:

```json
{
  "NIFTY": {
    "source": "NSE_DATA_INTELLIGENCE_COMPONENT_STOCKS",
    "asOf": "YYYY-MM-DD",
    "constituents": [{ "symbol": "EXACT_OFFICIAL_TRADING_SYMBOL", "weight": 0.0 }]
  },
  "BANKNIFTY": { "source": "NSE_DATA_INTELLIGENCE_COMPONENT_STOCKS", "asOf": "YYYY-MM-DD", "constituents": [] },
  "FINNIFTY": { "source": "NSE_DATA_INTELLIGENCE_COMPONENT_STOCKS", "asOf": "YYYY-MM-DD", "constituents": [] },
  "MIDCPNIFTY": { "source": "NSE_DATA_INTELLIGENCE_COMPONENT_STOCKS", "asOf": "YYYY-MM-DD", "constituents": [] },
  "SENSEX": { "source": "BSE_OFFICIAL_INDEX_COMPONENT_WEIGHTS", "asOf": "YYYY-MM-DD", "constituents": [] }
}
```

Each configured list must exactly match the index's official membership and contain every constituent once. NSE weights are rejected after 45 days; BSE weights after 100 days. BANKEX remains locked until its full official machine-readable membership and weights source is verified. The Worker will not treat a partial top-constituent factsheet as a complete index list.

NSE's public Data Intelligence portal says component weightage is monthly historical data updated on the 5th for the previous month; it is not intraday live weightage. Full ongoing/end-of-day constituent datasets may require a data subscription. Configure the variable only after confirming data rights and the exact index-specific export. Without valid config, breadth remains unweighted monitoring only and BUY CE/PE stays gated.

## Secrets
The Upstox Analytics token must remain only in the Cloudflare Worker secret `UPSTOX_ACCESS_TOKEN`. Never commit or share the token.

## Deployment
GitHub Pages deploys the PWA only. Cloudflare Worker deployment is separate. Changes to `cloudflare/worker.js` require a separate Worker deployment.
