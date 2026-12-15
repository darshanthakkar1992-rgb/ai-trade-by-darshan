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
- BUY/SELL signal generation remains disabled until the full agreed strategy and real-market confirmation are validated, including price action/key levels, option-chain OI/PCR, VWAP/volume, 20 EMA, RSI, heavyweight confirmation, fake breakout/breakdown filters, retest/confirmation candle, risk limits and early-exit logic.
- No broker orders are placed. `ordersEnabled` remains false.
- Demo mode is synthetic educational data and must never be interpreted as live market data or a trading recommendation.

## Endpoints
- `GET /health` — Worker health and token configuration status.
- `GET /api/ltp?instrument_key=...` — read-only LTP proxy.
- `GET /api/candles?instrument_key=NSE_INDEX%7CNifty%2050&interval=5` — read-only NIFTY Spot candles.
- `GET /api/nifty-future-candles?interval=5` — nearest NIFTY Futures candles with traded volume.
- `GET /api/option-chain?underlying=NIFTY&expiry=current_week` — current-week NIFTY option-chain snapshot.
- `GET /api/market-feed/authorize` — one-time WebSocket authorization URL; never share it.

## Secrets
The Upstox Analytics token must remain only in the Cloudflare Worker secret `UPSTOX_ACCESS_TOKEN`. Never commit or share the token.

## Deployment
GitHub Pages deploys the PWA only. Cloudflare Worker deployment is separate. Changes to `cloudflare/worker.js` require a separate Worker deployment.
