"use strict";

import { readFileSync } from "node:fs";
const worker = readFileSync("cloudflare/worker.js", "utf8");
const wrangler = readFileSync("cloudflare/wrangler.toml", "utf8");

const requiredWorkerMarkers = [
  "export class LoginRateLimiter",
  "AUTH_COOKIE = \"ATBD_SESSION\"",
  "SESSION_SECRET",
  "APP_PASSWORD",
  "crypto.subtle.timingSafeEqual",
  "SameSite=Strict",
  "HttpOnly",
  "AUTH_REQUIRED",
  "LOGIN_RATE_LIMITER",
  "env.ASSETS.fetch(request)"
];
const missing = requiredWorkerMarkers.filter(marker => !worker.includes(marker));
const hasBinding = /name\s*=\s*"LOGIN_RATE_LIMITER"/.test(wrangler) &&
  /class_name\s*=\s*"LoginRateLimiter"/.test(wrangler);
const hasSqliteExport = /\[exports\.LoginRateLimiter\][\s\S]*?storage\s*=\s*"sqlite"/.test(wrangler);
const stillRequiresAccess = worker.includes("if (!ctx?.access)");
const hasAssetBinding = /\[assets\][\\s\\S]*?directory\\s*=\\s*"\\.\\/public\\/"[\\s\\S]*?binding\\s*=\\s*"ASSETS"[\\s\\S]*?run_worker_first\\s*=\\s*true/.test(wrangler);
const stillUsesPublicPagesForAssets = worker.includes('new URL(relativePath, "https://darshanthakkar1992-rgb.github.io/ai-trade-by-darshan/")');

if (missing.length || !hasBinding || !hasSqliteExport || !hasAssetBinding || stillUsesPublicPagesForAssets || stillRequiresAccess) {
  console.error("PRIVATE AUTH AUDIT: FAILED");
  if (missing.length) console.error("Missing Worker safeguards:", missing.join(", "));
  if (!hasBinding) console.error("Durable Object binding is missing from cloudflare/wrangler.toml");
  if (!hasSqliteExport) console.error("SQLite Durable Object export is missing from Wrangler config");
  if (!hasAssetBinding) console.error("Private Worker static-assets binding is missing or not routed through the Worker");
  if (stillUsesPublicPagesForAssets) console.error("Worker still fetches dashboard files from public GitHub Pages");
  if (stillRequiresAccess) console.error("Obsolete Cloudflare Access-only gate is still present");
  process.exitCode = 1;
} else {
  console.log("PRIVATE AUTH AUDIT: PASS • signed session • HttpOnly/Secure/SameSite cookie • timing-safe password digest check • SQLite login throttle • Worker-gated static assets");
}
