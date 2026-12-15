# AI TRADE BY DARSHAN

Read-only market-data dashboard using the Upstox Analytics API through a Cloudflare Worker proxy.

## Current verified scope
- Upstox Analytics access token is stored as a Cloudflare Worker secret named `UPSTOX_ACCESS_TOKEN`.
- Cloudflare Worker provides read-only health, LTP, and historical/intraday candle routes.
- The app fetches actual NIFTY 50 five-minute candles in Live mode, sorts them chronologically, removes duplicate timestamps, and displays the latest 110 bars.
- The app price and chart are based on the latest returned candle close; the LTP endpoint is used only to obtain the previous-close reference for daily change.
- Live refresh is polled periodically; this is not a WebSocket tick stream.
- Other indices and alternate timeframes are not connected.
- Index candle volume has been returned as zero/unavailable in the verified feed, so VWAP and volume confirmation are unavailable and signals stay disabled.

## Safety
- Live mode is data display only.
- BUY/SELL signal generation is disabled until data quality, volume, option-chain, market breadth/heavyweight confirmation, and the agreed strategy are validated.
- No broker orders are placed. `ordersEnabled` remains false.
- Demo mode uses synthetic data and must never be interpreted as market data or trading advice.

## Endpoints
- `GET /health` — Worker health and token configuration status.
- `GET /api/ltp?instrument_key=...` — read-only LTP proxy.
- `GET /api/candles?instrument_key=NSE_INDEX%7CNifty%2050&interval=5` — read-only intraday candles.

Never commit or share the Upstox access token. Keep it only in the Cloudflare Worker secret store.
