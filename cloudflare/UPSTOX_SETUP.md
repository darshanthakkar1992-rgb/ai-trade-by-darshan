# AI TRADE BY DARSHAN — Upstox server foundation

This folder contains the read-only Cloudflare Worker source for the app.

## Safety
- The app remains **SIGNAL ONLY**. There are no order-placement routes.
- Never put an Upstox token in GitHub, browser JavaScript, HTML, or chat.
- Store it only as the Cloudflare Worker secret `UPSTOX_ACCESS_TOKEN`.
- The Worker returns market data only; it does not generate a BUY/SELL recommendation or place orders.

## Routes
- `GET /` or `GET /health`: server/provider/token-configuration status (never returns the token).
- `GET /api/status`: same status payload.
- `GET /api/ltp?instrument_key=NSE_INDEX%7CNifty%2050`: read-only Upstox LTP V3 proxy.
- `GET /api/candles?instrument_key=NSE_INDEX%7CNifty%2050&interval=5`: read-only historical/intraday NIFTY index candle proxy (1–300 minute interval).
- `GET /api/nifty-future-candles?interval=5`: resolves the nearest unexpired NIFTY futures contract from Upstox's current instrument master and returns its historical/intraday candles with actual traded volume (1–15 minute interval). Futures data is a separate volume/VWAP confirmation feed; it must not be treated as the NIFTY spot price.
- `GET /api/market-feed/authorize`: returns a one-time Upstox Market Data Feed V3 WebSocket URL; the access token stays inside the Worker.
- `GET /api/option-chain?underlying=NIFTY&expiry=current_week`: read-only NIFTY option-chain snapshot with strike-wise CE/PE OI, previous OI, volume, LTP and PCR. Supported expiry values: `current_week`, `next_week`, `far_week`, `current_month`, `next_month`, `far_month`, or `YYYY-MM-DD`.
- `OPTIONS`: CORS preflight.

The Worker accepts up to 100 comma-separated instrument keys per request. Use exact instrument keys from the current Upstox instrument master; do not guess index keys.

## Deploy after Upstox approval
1. In Cloudflare Dashboard, open Workers & Pages and select `ai-trade-by-darshan-server`.
2. Add a Worker secret named `UPSTOX_ACCESS_TOKEN` and paste the Analytics Access Token there. Do not add it as a plain-text variable.
3. Deploy the Worker source from `cloudflare/worker.js` to that Worker.
4. Check `/health`. Expected: `status: SERVER RUNNING`, `provider: UPSTOX`, `marketData: TOKEN_CONFIGURED`, `trading: SIGNAL ONLY`.
5. Test one confirmed instrument key through `/api/ltp`. A valid response has `ok: true` and Upstox quote data.
6. Test `/api/market-feed/authorize`; it should return `ok: true` and a one-time `wss://` URL. Never share or reuse the URL.
7. Test `/api/option-chain?underlying=NIFTY&expiry=current_week`; it should return `ok: true`, a real expiry date, and non-empty strike rows.
8. Test `/api/nifty-future-candles?interval=5`; it should return `ok: true`, a current NIFTY futures `instrumentKey`, `tradingSymbol`, candle rows, and a positive `volumeCandleCount` during an active session. If the count is zero or the endpoint errors, do not enable volume/VWAP confirmations.

If Upstox approval/token generation is still pending, leave the secret unset. The Worker will report `NOT_CONFIGURED` and will not fabricate prices.

## API reference
- Upstox LTP Quotes V3: https://upstox.com/developer/api-documentation/ltp-v3/
- Upstox Market Data Feed V3 (streaming): https://upstox.com/developer/api-documentation/v3/get-market-data-feed/

## Current live-data implementation and validation status
The earlier instruction below to build a live-data adapter was written before the current implementation and is superseded. The current app has a separate read-only live-data path: the Cloudflare Worker owns the Upstox V3 upstream WebSocket relay, the browser subscribes to the six supported index instruments in LTPC mode, and the scanner obtains official candles, futures data, option-chain snapshots and breadth through Worker APIs. Synthetic demo mode remains separate from live mode. Remaining validation is operational: verify simultaneous fresh ticks for all six indexes, background-tab/app return behavior on PC and mobile during market hours, and the live signal engine against fresh market data. Do not treat code presence or a successful deployment as proof of live-market behavior. Do not place broker orders.


## Current implementation notes
- The browser uses Upstox Market Data Feed V3 over WebSocket and Protobuf. It falls back to the existing quote polling path if the WebSocket is not connected, and retries a disconnected socket.
- The NIFTY option-chain panel refreshes every 30 seconds. The total PCR shown is total Put OI divided by total Call OI. Highest-OI strikes are reference levels only, not guaranteed support/resistance.
- NIFTY index feed does not provide traded volume in the same way as an equity/derivative contract. Do not fabricate index volume or claim a volume-based VWAP is valid when the source volume is zero.
- The GitHub Action deploys `cloudflare/worker.js` together with the bundled `cloudflare/public/` dashboard assets. The Worker authenticates each dashboard and asset request before serving it. Use the Worker URL directly for mobile and PC testing; GitHub Pages is no longer required for app hosting. Live WebSocket and option-chain data must still be tested after each deployment.


## NIFTY futures volume feed
The Worker dynamically resolves the nearest unexpired NIFTY futures contract from Upstox's compressed BOD instrument master. It does not hardcode an expiry-specific instrument key. The futures candles supply actual derivative traded volume for a separate VWAP/volume confirmation stream. The NIFTY index remains the underlying spot reference; do not compare spot directly against futures VWAP without an explicit basis adjustment or a matching futures live price.
