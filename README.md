# AI TRADE BY DARSHAN

Read-only market-data dashboard and multi-index scanner using Upstox Analytics through a Cloudflare Worker proxy.

## Live data scope
- NIFTY 50 Spot 5-minute candles are fetched from Upstox historical + intraday candle APIs.
- Upstox Market Data Feed V3 is relayed through the Cloudflare Durable Object and the browser subscribes to the six supported index instruments (NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY, SENSEX and BANKEX) in LTPC mode. The selected NIFTY chart's in-progress 5-minute bar is provisional; official candle history remains the OHLC source of truth. The six-index scanner's candle/derivative/breadth inputs are fetched through the read-only Worker APIs.
- LTP polling is a fallback when the WebSocket is not connected.
- Nearest unexpired NIFTY Futures candles provide derivative traded volume. Futures are not treated as the NIFTY Spot price.
- A Spot-equivalent VWAP is shown only as an estimate: Futures typical-price candle VWAP adjusted by the latest completed matching Futures-minus-Spot candle basis. It is not tick-by-tick exchange VWAP.
- NIFTY option-chain snapshots provide strike-wise CE/PE OI, previous OI, volume, LTP and a PCR calculated from the returned strike rows. Nearby OI maxima are reference levels, not guaranteed support/resistance.
- The six-index scanner fetches official Spot candles across 1, 2, 3, 5, 10, 15, 30, 60, 120 and 240-minute intervals. A separate six-index paper-position manager supports per-index positions, exact selected-contract quotes, fresh bid-side exits and an index-labelled local journal. During the current live-feed and signal-validation phase, it runs in monitor-only mode: saved positions can be monitored, but new paper entries are disabled unless explicitly enabled.
- The scanner evaluates eligible directional timeframes with completed-candle breakout/retest price action, current index option-chain OI/PCR and contract liquidity, 5-minute futures VWAP confirmation, and official weighted constituent breadth. Unweighted advance/decline data is monitoring-only.
- Scanner signal evaluation is staged: the six 5-minute spot feeds are loaded first, then 1m/2m/3m/15m/30m confirmations are prioritized so 1m/2m/3m/5m BUY CE/BUY PE candidates can be evaluated while 10m/60m/120m/240m feeds continue in the background. It does not require 60/60 feeds or a completed 240m candle before short-timeframe signals can appear. 1/2/3/5-minute setups require 15m + 30m agreement; 10/15m require 30m + 60m; 30m requires 60m + 120m; 60m requires 120m + 240m; 120m requires 240m. The 240m frame has no higher supported confirmation timeframe and therefore cannot produce a gated setup.
- Multi-timeframe entry plans must remain within 0.5% of the current 5-minute spot reference. This prevents a completed but older higher-timeframe candle from creating a stale option entry plan.
- Scanner `BUY CE` / `BUY PE` candidates require completed-candle price action, required higher-timeframe alignment, verified breadth, fresh option-chain/futures inputs, a liquid contract, and an index-price risk plan. The dashboard signal cards use the index Spot Entry/Target/SL levels and label the option LTP as a chain snapshot; these are signal candidates, not broker orders or guaranteed trade instructions. A candidate stops displaying as actionable when its option-chain validation is older than 120 seconds.

## Background feed, scheduled signal validation and ChatGPT health access
- A Cloudflare scheduled trigger starts and refreshes the six-index Upstox LTPC relay and runs the background signal validator every two minutes. The Durable Object keeps the upstream WebSocket active after the browser closes and reconnects it on its 14-minute maintenance alarm.
- The background validator reuses the same scanner modules as the browser: six indexes × ten supported timeframes, completed-candle technical bias, higher-timeframe alignment, previous-session price-action checks, two-expiry option-chain validation, Futures VWAP/relative-volume confirmation and official weighted constituent breadth.
- Scheduled validation runs only while there is no recent signed-in dashboard heartbeat (90-second activity window). This lets scans take over if a mobile browser suspends while its WebSocket remains open. A Durable Object lock prevents overlapping scheduled scans; when the dashboard becomes active during a scan, that background result is not saved and the live browser scanner remains the active path.
- Only a compact, owner-private scan summary is stored in the Durable Object. Raw WebSocket messages, raw candles, option-chain rows, bid/ask/option LTP fields and broker credentials are not stored in the background signal snapshot.
- The authenticated `/api/background-signals` endpoint returns the latest compact scan summary to the signed-in owner dashboard. BUY CE / BUY PE candidates expire after 120 seconds; expired candidates are converted to WAIT and are never returned as fresh actionable signals.
- The public `/mcp` endpoint exposes one read-only tool, `get_app_operational_status`, and `/api/assistant/health` returns the same operational-only status. Neither endpoint returns prices, candles, option-chain rows, signals, paper positions, broker credentials or account data. Owner login remains required for the dashboard and all market-data APIs.
- Upstox's API policy prohibits redistributing raw market data to third parties. This connection therefore remains intentionally limited to operational health; live market data and derived trading signals are not exposed to ChatGPT.

## Private owner login
- Upstox market data in this project is for the account holder's own private use. It must not be displayed to other users of a website/app, including a free paper-trading or educational platform. The Cloudflare Worker URL is the canonical app entry point. The dashboard files are bundled with the Worker and are served only after the owner-password session check. After the repository is made private, use the Worker URL directly; GitHub Pages on a GitHub Free personal account is not the hosting layer.
- The Worker serves a private owner-password login page. All dashboard assets, `/health`, and every market-data API require a valid signed session. Anonymous APIs return `AUTH_REQUIRED`; the login endpoint is the only public application route.
- Successful login creates an 8-hour HMAC-SHA-256 signed session cookie with `HttpOnly`, `Secure`, `SameSite=Strict`, and `Path=/`. Login requests require the exact same-origin `Origin` header. The Worker compares SHA-256 password digests using Cloudflare's timing-safe comparison.
- A SQLite-backed Durable Object throttles login attempts centrally: up to 5 attempts per client IP and 30 attempts globally per 15-minute window. If the rate limiter is unavailable, login fails closed.
- Cloudflare lists Durable Objects on Workers Free with 100,000 requests/day and 100,000 SQLite rows written/day. On the Free plan, operations beyond included limits fail instead of creating an overage bill; paid plans have separate included allowances and possible overage charges.
- Required Cloudflare Worker secrets: `APP_PASSWORD` (at least 16 bytes) and `SESSION_SECRET` (at least 32 bytes), in addition to `UPSTOX_ACCESS_TOKEN`. Set them in Cloudflare Dashboard → Workers & Pages → `ai-trade-by-darshan-server` → Settings → Variables and Secrets. Mark all three as secrets. Never commit or send them in chat.
- The Durable Object binding and SQLite class export are declared in `cloudflare/wrangler.toml`; deployment provisions the namespace. GitHub Actions verifies the anonymous gate and login boundary but does not receive the owner's password. An authenticated live-feed test must be completed in the owner's signed-in browser.

## Data-quality safeguards
- Live Spot candles, Futures candles, option-chain snapshots and WebSocket ticks are checked for timestamps/freshness.
- Delayed WebSocket ticks are rejected while the market is open.
- Duplicate candle timestamps are removed and OHLC consistency is checked.
- A provisional WebSocket bar never replaces an older completed official candle.
- Futures volume comparison uses completed candles only. Early-session VWAP can become ready after at least three completed current-session 5-minute bars, but only when the latest bar also exceeds its same-time average from at least three prior sessions; insufficient history, below-average volume or misaligned Spot/Futures candles still locks the signal.
- Failed/stale option-chain refreshes clear old displayed values rather than leaving them looking live.
- EMA, Wilder RSI, MACD and Wilder ADX calculations are isolated in `market-math.js` and covered by automated Node unit tests.

## Signal and execution safety
- The primary NIFTY legacy paper engine uses completed NIFTY 5-minute Spot candles and its existing freshness, futures VWAP/volume, option-chain, heavyweight and risk gates. It is retained for compatibility with previously saved local positions; the six-index scanner is the current source of new live signal candidates.
- The separate six-index scanner evaluates eligible timeframes in stages and displays BUY CE / BUY PE only when that index's verified weighted breadth, current option chain, futures VWAP/relative-volume, completed-candle price-action/risk plan and required higher-timeframe direction agree. Missing, stale, unweighted or conflicting inputs fail closed. Live Signal cards are driven directly from fresh scanner candidates and do not require a paper position to be opened.
- The strategy is still under validation; paper results are not evidence of profitability and must be reviewed over time. The dashboard can return WAIT / NO ENTRY whenever confirmations are missing or conflict.
- The six-index paper-position manager monitors saved positions using fresh exact-contract Upstox quotes; underlying early exit requires repeated reversal confirmation. New paper entries are intentionally disabled during live-data/signal validation and require an explicit opt-in after that stage is approved.
- Closed NIFTY paper positions are recorded in a local browser journal with premium points per unit, win rate and counts; when the official contract lot size is present, the journal also calculates one-lot gross premium P&L. Brokerage, taxes and slippage are excluded. The journal is stored per browser/device and is not synced across devices.
- No broker orders are placed. The Cloudflare Worker is read-only and returns `ordersEnabled: false`.
- Demo mode is synthetic educational data and must never be interpreted as live market data or a trading recommendation.

## Endpoints
- `GET /health` — private Worker health and token configuration status (owner session required).
- `GET /api/assistant/health` — public operational-only status; no market data or signals.
- `POST /mcp` — stateless MCP endpoint with the `get_app_operational_status` tool only.
- `GET /api/ltp?instrument_key=...` — read-only LTP proxy.
- `GET /api/candles?instrument_key=NSE_INDEX%7CNifty%2050&interval=5` — read-only NIFTY Spot candles.
- `GET /api/nifty-future-candles?interval=5` — nearest NIFTY Futures candles with traded volume.
- `GET /api/option-chain?underlying=NIFTY&expiry=current_week` — current-week NIFTY option-chain snapshot.
- `GET /api/index-universe` — official instrument-master resolution for the supported index universe.
- `GET /api/index-candles?index=NIFTY&interval=5` — read-only Spot candles for a supported index and minute interval.
- `GET /api/index-futures-candles?index=NIFTY&interval=5` — nearest unexpired index Futures candles with traded volume.
- `GET /api/index-option-chain?index=NIFTY&expiry=current_week` — read-only option-chain snapshot for a supported index.
- `GET /api/index-breadth?index=NIFTY` — official constituent quotes plus weighted or monitoring-only advance/decline breadth.
- `GET /api/market-feed/authorize` — one-time Upstox V3 WebSocket authorization URL used by the server-side relay for the subscribed index instruments; never share it.
- Legacy NIFTY-only routes `/api/ltp`, `/api/candles`, `/api/nifty-future-candles` and `/api/option-chain` remain available for the primary dashboard.

## Official weighted constituent breadth
The scanner accepts heavyweight breadth only when the Worker returns `mode: "WEIGHTED_CONSTITUENT"` with verified source provenance, a fresh weight as-of date, an exact match to official constituent membership, complete fresh Upstox quotes, and weights summing to 100% (±0.5%). Membership-only advance/decline remains monitoring data and cannot unlock CE/PE candidates.

The Cloudflare Worker secret `OFFICIAL_INDEX_WEIGHTS_JSON` is prepared automatically from the latest official NSE monthly-report ZIP by `scripts/prepare-nse-weights.mjs`. The script extracts the four index PDFs, validates constituent counts and a 100% total (±0.5%), then exact-matches every symbol against the official NSE constituent CSV before uploading the private secret. The deployment workflow refreshes it after the 5th of each month; if any source, membership, date or total check fails, it leaves the prior secret unchanged. Never estimate weights, use unofficial sites, or hardcode sample values. Expected shape:

```json
{
  "NIFTY": {
    "source": "NSE_INDICES_MONTHLY_REPORT_WEIGHTAGE",
    "asOf": "YYYY-MM-DD",
    "constituents": [{ "symbol": "EXACT_OFFICIAL_TRADING_SYMBOL", "weight": 0.0 }]
  },
  "BANKNIFTY": { "source": "NSE_INDICES_MONTHLY_REPORT_WEIGHTAGE", "asOf": "YYYY-MM-DD", "constituents": [] },
  "FINNIFTY": { "source": "NSE_INDICES_MONTHLY_REPORT_WEIGHTAGE", "asOf": "YYYY-MM-DD", "constituents": [] },
  "MIDCPNIFTY": { "source": "NSE_INDICES_MONTHLY_REPORT_WEIGHTAGE", "asOf": "YYYY-MM-DD", "constituents": [] },
  "SENSEX": { "source": "BSE_OFFICIAL_INDEX_COMPONENT_WEIGHTS", "asOf": "YYYY-MM-DD", "constituents": [] }
}
```

Each configured list must exactly match the index's official membership and contain every constituent once. NSE weights are rejected after 45 days; BSE weights after 100 days. Only the four NSE indexes are currently configured as weighted constituents. SENSEX and BANKEX have verified official BSE membership, but remain unweighted monitoring until a complete official BSE weight dataset is available; a partial factsheet is not treated as a full index list.

BSE source-access findings (checked against the November 2026 official methodology):
- BSE's methodology says the constituent pro-forma files supplied around each rebalance contain the full constituent set, corresponding weights and index shares. It separately states that daily constituent and index-level data are available via subscription. The official contact for product/data access is bseindex@bseindia.com.
- The 30 November 2026 public SENSEX factsheet shows only the top 10 constituent weights, not the complete 30-member weight set, so it cannot unlock verified weighted breadth by itself.
- The current BSE BANKEX methodology applies a 19% single-stock cap, a 43% aggregate cap on the top 3, and a 60% aggregate cap on the top 5, with excess redistributed proportionally. These are methodology limits, not the actual current constituent weights.
- Until complete, current official BSE weights and matching constituent data are obtained and validated, SENSEX and BANKEX remain unweighted monitoring only. Do not substitute third-party weights or reconstruct capped weights from approximate market-cap figures.

Official references: [BSE Indices Methodology (November 2026)](https://www.bseindices.com/Downloads/BSE_Indices_Methodology.pdf) · [BSE SENSEX Factsheet (30 November 2026)](https://www.bseindices.com/Downloads/Factsheet/Factsheet_BSESENSEX_Nov2026.pdf).

The verified NSE monthly-report source is the official "Indices Market Capitalisation & Weightage" ZIP. The November 2026 archive contains complete PDFs for NIFTY 50 (50 rows; 100.01%), NIFTY Bank (14; 100.00%), NIFTY Financial Services (20; 100.00%) and NIFTY Midcap Select (25; 99.96%), all dated 30 November 2026. All four PDFs' symbols now match their current official NSE constituent CSVs exactly. The PDFs provide monthly reference weights, not intraday weights.

The Worker accepts the source label `NSE_INDICES_MONTHLY_REPORT_WEIGHTAGE` and enforces an as-of age limit of 45 days, an exact configured membership match, and a 100% total within ±0.5%. The monthly export automation fails closed and preserves no newly invalid list. NSE also offers subscription products for ongoing/end-of-day constituent data; confirm data rights and licensing before wider or commercial distribution. Without valid config, breadth remains unweighted monitoring only and BUY CE/PE stays gated.

## Secrets
The Upstox Analytics token must remain only in the Cloudflare Worker secret `UPSTOX_ACCESS_TOKEN`. Keep `APP_PASSWORD` and `SESSION_SECRET` as Worker secrets as well. Never commit or share any of them.

## Deployment
- The five-minute Cloudflare Cron trigger is configured in `cloudflare/wrangler.toml`; after deployment it starts the background feed relay without requiring the owner to leave the dashboard open.
The Cloudflare Worker URL is the canonical app URL for mobile and PC. The Worker serves dashboard files from its bundled `cloudflare/public/` assets, and `run_worker_first = true` ensures every asset request passes through the owner-password session gate before delivery. The old GitHub Pages redirect is only a temporary legacy entry while GitHub Pages remains enabled; use the Worker URL directly before making the repository private. Set `APP_PASSWORD`, `SESSION_SECRET`, and `UPSTOX_ACCESS_TOKEN` as Cloudflare Worker secrets before signing in. The PWA service worker caches static assets only; `/api/*` and `/health` are network-only and return `LIVE_DATA_UNAVAILABLE_OFFLINE` when disconnected. Changes to `cloudflare/worker.js` and `cloudflare/wrangler.toml` deploy through the GitHub Action; the Action also refreshes the verified NSE weights secret monthly.

## Six-index read-only paper-position monitoring

The paper manager is integrated with the live scanner and exact-contract quote endpoint, but the deployed Live mode currently starts it with `allowNewEntries: false`. This preserves monitoring of any previously saved position without creating new simulated entries while live-feed and signal accuracy are still being validated.

The live scanner streams eligible completed-candle candidates into the independent paper manager without waiting for unrelated long timeframes. A candidate can open a position only after a fresh Upstox V3 full-quote snapshot matches the exact selected option instrument, index, CE/PE side, expiry and official lot size; executable bid/ask depth and the underlying index quote must also be fresh. NSE and BSE market status are verified separately.

Each index maintains its own browser-local paper position and journal. The experimental model enters at the ask, monitors exits at the bid, uses a 20% premium stop and a 1.5R premium target, and can request an early exit after confirmed underlying reversal on completed five-minute candles. Delayed candle refreshes replay every unseen completed bar so earlier target/stop events are not skipped. Switching to Demo pauses live paper monitoring and does not erase the saved paper positions.

This remains a paper-only experiment. No broker order endpoints are used. Premium stop/target assumptions, option quote fills, market behaviour and strategy accuracy require multiple live-session validation before they should be treated as reliable. SENSEX and BANKEX remain signal-locked until verified official BSE constituent weights are available.
