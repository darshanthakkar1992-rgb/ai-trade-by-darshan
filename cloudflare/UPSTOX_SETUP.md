# AI TRADE BY DARSHAN — Upstox server foundation

This folder contains the read-only Cloudflare Worker source for the app.

## Safety
- The app remains **SIGNAL ONLY**. There are no order-placement routes.
- Never put an Upstox token in GitHub, browser JavaScript, HTML, or chat.
- Store it only as the Cloudflare Worker secret `UPSTOX_ACCESS_TOKEN`.
- The Worker returns market quotes only; it does not generate a BUY/SELL recommendation by itself.

## Routes
- `GET /` or `GET /health`: server/provider/token-configuration status (never returns the token).
- `GET /api/status`: same status payload.
- `GET /api/ltp?instrument_key=NSE_INDEX%7CNifty%2050`: read-only Upstox LTP V3 proxy.
- `GET /api/candles?instrument_key=NSE_INDEX%7CNifty%2050&interval=5`: read-only current-day intraday candle proxy (1–300 minute interval).
- `OPTIONS`: CORS preflight.

The Worker accepts up to 100 comma-separated instrument keys per request. Use exact instrument keys from the current Upstox instrument master; do not guess index keys.

## Deploy after Upstox approval
1. In Cloudflare Dashboard, open Workers & Pages and select `ai-trade-by-darshan-server`.
2. Add a Worker secret named `UPSTOX_ACCESS_TOKEN` and paste the Analytics Access Token there. Do not add it as a plain-text variable.
3. Deploy the Worker source from `cloudflare/worker.js` to that Worker.
4. Check `/health`. Expected: `status: SERVER RUNNING`, `provider: UPSTOX`, `marketData: TOKEN_CONFIGURED`, `trading: SIGNAL ONLY`.
5. Test one confirmed instrument key through `/api/ltp`. A valid response has `ok: true` and Upstox quote data.

If Upstox approval/token generation is still pending, leave the secret unset. The Worker will report `NOT_CONFIGURED` and will not fabricate prices.

## API reference
- Upstox LTP Quotes V3: https://upstox.com/developer/api-documentation/ltp-v3/
- Upstox Market Data Feed V3 (streaming): https://upstox.com/developer/api-documentation/v3/get-market-data-feed/

## Important next engineering step
The current PWA chart and indicators are still synthetic-demo logic. After the server is deployed and a real feed is verified, implement a separate live-data adapter and construct five-minute candles from timestamped live ticks. Keep demo and live data paths isolated, and do not enable live signals until real-data handling, market hours, stale-feed detection, and exit logic have been tested.
