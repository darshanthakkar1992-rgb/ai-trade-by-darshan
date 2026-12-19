"use strict";

// CI checks the public boundary of the private, read-only Cloudflare Worker.
// Authenticated market-data endpoints are intentionally not called here:
// CI has no owner session and must not be given the owner's password or token.
const BASE = "https://ai-trade-by-darshan-server.darshanthakkar1992.workers.dev";

async function main() {
  const origin = new URL(BASE).origin;

  const apiProbe = await fetch(BASE + "/health", {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(30000),
    cache: "no-store"
  });
  const apiText = await apiProbe.text();
  let apiBody = null;
  try { apiBody = apiText ? JSON.parse(apiText) : null; } catch {}
  if (apiProbe.status !== 401 || apiBody?.error !== "AUTH_REQUIRED") {
    throw new Error("Anonymous health/API request was not blocked by the private session gate: HTTP " +
      apiProbe.status + " • " + apiText.slice(0, 220));
  }

  const landing = await fetch(BASE + "/", {
    headers: { Accept: "text/html" },
    signal: AbortSignal.timeout(30000),
    cache: "no-store"
  });
  const landingHtml = await landing.text();
  if (landing.status !== 200 || !/AI TRADE BY DARSHAN/.test(landingHtml) ||
      !landingHtml.includes("api/auth/login") || !landingHtml.includes("Owner password")) {
    throw new Error("Private owner login page was not served correctly");
  }

  const directIndex = await fetch(BASE + "/index.html", {
    headers: { Accept: "text/html" },
    signal: AbortSignal.timeout(30000),
    cache: "no-store"
  });
  const directIndexHtml = await directIndex.text();
  if (directIndex.status !== 200 || !directIndexHtml.includes("Owner password") ||
      !directIndexHtml.includes("api/auth/login")) {
    throw new Error("Direct index.html request did not return the protected login page");
  }

  for (const path of ["/script.js", "/styles.css"]) {
    const assetProbe = await fetch(BASE + path, {
      headers: { Accept: "*/*" },
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
      cache: "no-store"
    });
    const assetText = await assetProbe.text();
    if (assetProbe.status !== 302 || assetText.includes("function ") || assetText.includes("AI TRADE BY DARSHAN")) {
      throw new Error("Anonymous dashboard asset was not blocked by the private session gate: " +
        path + " • HTTP " + assetProbe.status);
    }
  }

  const originProbe = await fetch(BASE + "/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "ci-invalid-password" }),
    cache: "no-store"
  });
  const originBody = await originProbe.json().catch(() => ({}));
  if (originProbe.status !== 403 || originBody?.error !== "ORIGIN_NOT_ALLOWED") {
    throw new Error("Login endpoint did not reject a missing/untrusted Origin header");
  }


  console.log("PRIVATE AUTH GATE: PASS • anonymous APIs and dashboard assets denied • login page served • untrusted login origin denied");
  console.log("AUTHENTICATED MARKET DATA: NOT TESTED BY CI • requires a private owner session");
  console.log("OWNER PASSWORD CHECK: SKIPPED • CI does not consume the production login-attempt limiter");
}

main().catch(error => {
  console.error("PRIVATE WORKER AUTH SMOKE TEST FAILED:", error.message);
  process.exitCode = 1;
});
