"use strict";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const WORKER_NAME = "ai-trade-by-darshan-server";
const WORKER_HOST = WORKER_NAME + ".darshanthakkar1992.workers.dev";

async function request(path) {
  const response = await fetch(API + path, {
    headers: {
      "Authorization": "Bearer " + TOKEN,
      "Accept": "application/json"
    },
    signal: AbortSignal.timeout(30000)
  });
  const raw = await response.text();
  let body = null;
  try { body = raw ? JSON.parse(raw) : null; } catch {}
  if (!response.ok || body?.success !== true) {
    const messages = Array.isArray(body?.errors)
      ? body.errors.map(item => item.message).join("; ")
      : "";
    throw new Error("Cloudflare API HTTP " + response.status +
      (messages ? ": " + messages : "") +
      " • response=" + raw.slice(0, 300).replace(/\\s+/g, " "));
  }
  return body.result;
}

function includeTypes(policy) {
  const rules = [...(policy?.include || []), ...(policy?.require || []), ...(policy?.exclude || [])];
  return [...new Set(rules.flatMap(rule => Object.keys(rule || {})))];
}

async function main() {
  if (!ACCOUNT_ID || !TOKEN) {
    console.log("ACCESS AUDIT: SKIPPED • Cloudflare account/token secrets missing");
    return;
  }

  try {
    const [scripts, apps] = await Promise.all([
      request("/accounts/" + encodeURIComponent(ACCOUNT_ID) + "/workers/scripts?per_page=100"),
      request("/accounts/" + encodeURIComponent(ACCOUNT_ID) + "/access/apps?per_page=100")
    ]);

    const worker = Array.isArray(scripts)
      ? scripts.find(item => item?.id === WORKER_NAME || item?.name === WORKER_NAME)
      : null;
    const scriptId = worker?.id || worker?.name || WORKER_NAME;
    const matches = (Array.isArray(apps) ? apps : []).filter(app => {
      const destinations = Array.isArray(app?.destinations) ? app.destinations : [];
      const workerDestination = destinations.some(destination =>
        destination?.type === "worker" &&
        String(destination?.worker_id || "") === String(scriptId)
      );
      const hostnameDestination = destinations.some(destination =>
        destination?.type === "public" &&
        String(destination?.uri || "").toLowerCase().includes(WORKER_HOST)
      );
      const legacyHostname = Array.isArray(app?.self_hosted_domains) &&
        app.self_hosted_domains.some(domain => String(domain).toLowerCase().includes(WORKER_HOST));
      return workerDestination || hostnameDestination || legacyHostname;
    });

    if (!worker) {
      console.log("ACCESS AUDIT: WORKER SCRIPT NOT FOUND IN ACCOUNT SCRIPT LIST");
    }
    if (!matches.length) {
      console.log("ACCESS AUDIT: NO MATCHING WORKER-LEVEL OR HOSTNAME ACCESS APPLICATION FOUND");
      console.log("ACCESS AUDIT ACTION: enable Workers & Pages → " + WORKER_NAME +
        " → Access → Protect this Worker → All traffic, with an owner-only allow policy.");
      return;
    }

    for (const app of matches) {
      const policies = Array.isArray(app.policies) ? app.policies : [];
      console.log("ACCESS AUDIT APPLICATION:", JSON.stringify({
        id: app.id,
        name: app.name,
        type: app.type,
        destinations: app.destinations,
        legacyDomains: app.self_hosted_domains || [],
        policies: policies.map(policy => ({
          decision: policy.decision,
          includeRuleTypes: includeTypes(policy),
          excludeRuleTypes: (policy.exclude || []).flatMap(rule => Object.keys(rule || {})),
          requireRuleTypes: (policy.require || []).flatMap(rule => Object.keys(rule || {}))
        }))
      }));
    }
    const hasAllow = matches.some(app =>
      (app.policies || []).some(policy => policy.decision === "allow")
    );
    console.log("ACCESS AUDIT:", hasAllow
      ? "MATCHING APPLICATION WITH ALLOW POLICY FOUND • review rule types and email scope in Cloudflare Dashboard"
      : "MATCH FOUND BUT NO ALLOW POLICY VISIBLE • MANUAL REVIEW REQUIRED");
  } catch (error) {
    const message = String(error?.message || error);
    if (/access\.api\.error\.not_enabled|Access is not enabled/i.test(message)) {
      console.log("ACCESS AUDIT: ZERO TRUST ACCESS IS NOT ENABLED FOR THIS ACCOUNT");
      console.log("ACCESS AUDIT ACTION: Complete initial Zero Trust setup, then protect this Worker with an owner-only allow policy.");
      return;
    }
    console.log("ACCESS AUDIT: NOT VERIFIABLE • " + message.slice(0, 500));
    console.log("ACCESS AUDIT NOTE: The API token may need Access: Apps Read / Zero Trust Read in addition to Workers Scripts permissions.");
  }
}

main().catch(error => {
  console.error("ACCESS AUDIT FAILED:", error.message);
  process.exitCode = 1;
});
