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

  const badLogin = await fetch(BASE + "/api/auth/login", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Origin": origin
    },
    body: JSON.stringify({ password: "ci-invalid-password" }),
    cache: "no-store"
  });
  const badLoginBody = await badLogin.json().catch(() => ({}));
  const invalidCredentials = badLogin.status === 401 && badLoginBody?.error === "INVALID_CREDENTIALS";
  const notConfigured = badLogin.status === 503 && badLoginBody?.error === "AUTH_NOT_CONFIGURED";
  const throttled = badLogin.status === 429 && badLoginBody?.error === "LOGIN_RATE_LIMITED";
  if (!invalidCredentials && !notConfigured && !throttled) {
    throw new Error("Login request failed outside the expected fail-closed responses: HTTP " +
      badLogin.status + " • " + JSON.stringify(badLoginBody).slice(0, 220));
  }

  console.log("PRIVATE AUTH GATE: PASS • anonymous APIs denied • login page served • cross-origin login denied");
  console.log("AUTHENTICATED MARKET DATA: NOT TESTED BY CI • requires a private owner session");
  console.log("LOGIN CONFIGURATION:", notConfigured
    ? "owner login is not configured"
    : throttled ? "login rate limit is active" : "invalid CI credential was rejected");
}

main().catch(error => {
  console.error("PRIVATE WORKER AUTH SMOKE TEST FAILED:", error.message);
  process.exitCode = 1;
});
