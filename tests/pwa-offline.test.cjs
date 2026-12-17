"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const html = fs.readFileSync("index.html", "utf8");
const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
const swSource = fs.readFileSync("sw.js", "utf8");

function cachedFilesFromSource(source = swSource) {
  const match = source.match(/const FILES_TO_CACHE = \[([\s\S]*?)\];/);
  assert.ok(match, "service worker must declare its precache list");
  return Function('"use strict"; return [' + match[1] + '];')();
}

function createHarness(fetchImpl) {
  const listeners = new Map();
  const store = new Map();
  const cacheNames = new Set(["old-app-cache"]);
  const cache = {
    async addAll(files) {
      for (const file of files) store.set(new URL(file, "https://app.example/").href, new Response("pre-cached"));
    },
    async put(key, response) {
      const url = typeof key === "string" ? new URL(key, "https://app.example/").href : key.url;
      store.set(url, response.clone());
    },
    async match(key) {
      const url = typeof key === "string" ? new URL(key, "https://app.example/").href : key.url;
      const response = store.get(url);
      return response ? response.clone() : undefined;
    }
  };
  const caches = {
    async open(name) {
      cacheNames.add(name);
      return cache;
    },
    async keys() { return [...cacheNames]; },
    async delete(name) { cacheNames.delete(name); return true; },
    async match(key) { return cache.match(key); }
  };
  const clients = {
    claimed: false,
    async matchAll() { return []; },
    async openWindow() { return undefined; },
    async claim() { this.claimed = true; }
  };
  const self = {
    location: new URL("https://app.example/"),
    clients,
    addEventListener(name, handler) { listeners.set(name, handler); },
    async skipWaiting() { self.skippedWaiting = true; }
  };
  const context = { self, caches, URL, Response, Headers, Request, fetch: fetchImpl, console };
  vm.runInNewContext(swSource, context, { filename: "sw.js" });
  return {
    listeners, store, cacheNames, clients, self,
    async dispatchFetch(url, { method = "GET", mode = "cors" } = {}) {
      let responsePromise = null;
      const wait = [];
      const request = new Request(new URL(url, self.location).href, { method, mode });
      listeners.get("fetch")({
        request,
        respondWith(promise) { responsePromise = Promise.resolve(promise); },
        waitUntil(promise) { wait.push(Promise.resolve(promise)); }
      });
      if (!responsePromise) return { handled: false, response: null, wait };
      const response = await responsePromise;
      await Promise.all(wait);
      return { handled: true, response, wait };
    }
  };
}

test("PWA manifest is valid and its start URL stays inside its declared scope", () => {
  assert.equal(manifest.name, "AI TRADE BY DARSHAN");
  assert.equal(manifest.display, "standalone");
  const scope = new URL(manifest.scope, "https://app.example/");
  const start = new URL(manifest.start_url, scope);
  assert.equal(start.origin, scope.origin);
  assert.ok(start.pathname.startsWith(scope.pathname));
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
  for (const icon of manifest.icons) {
    assert.ok(fs.existsSync(icon.src.replace(/^\.\//, "")), "missing PWA icon: " + icon.src);
    assert.match(icon.sizes, /^\d+x\d+$/);
  }
});

test("every local dashboard script and stylesheet is present in the service-worker precache", () => {
  const precache = cachedFilesFromSource();
  const localAssets = [...html.matchAll(/<(?:script|link)\b[^>]*?(?:src|href)="([^"]+)"/g)]
    .map(match => match[1])
    .filter(value => value.startsWith("./") && /\.(?:js|css|json|png)(?:\?|$)/i.test(value));
  assert.ok(localAssets.length >= 8, "expected the local application assets to be discoverable");
  for (const asset of localAssets) {
    assert.ok(precache.includes(asset), "local asset is not precached with its exact version: " + asset);
    const file = asset.split("?")[0].replace(/^\.\//, "");
    assert.ok(fs.existsSync(file), "local asset is missing from the repository: " + file);
  }
});

test("market API and health routes are network-only and never serve a cached stale response", async () => {
  const harness = createHarness(async () => { throw new Error("offline"); });
  await (await harness.cacheNames).values;
  const apiUrl = "https://app.example/api/option-chain?underlying=NIFTY";
  harness.store.set(apiUrl, new Response(JSON.stringify({ pcr: 9.99 }), { status: 200 }));
  const api = await harness.dispatchFetch(apiUrl);
  assert.equal(api.handled, true);
  assert.equal(api.response.status, 503);
  assert.deepEqual(await api.response.json(), { ok: false, error: "LIVE_DATA_UNAVAILABLE_OFFLINE" });

  const health = await harness.dispatchFetch("https://app.example/health");
  assert.equal(health.response.status, 503);
  assert.deepEqual(await health.response.json(), { ok: false, error: "LIVE_DATA_UNAVAILABLE_OFFLINE" });
  assert.equal(harness.store.has(apiUrl), true, "test fixture remains cached but is not returned");
});

test("successful market API responses are not copied into the service-worker cache", async () => {
  const harness = createHarness(async () => new Response('{"ok":true}', {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=900" }
  }));
  const url = "https://app.example/api/index-candles?index=NIFTY&interval=5";
  const result = await harness.dispatchFetch(url);
  assert.equal(result.response.status, 200);
  assert.equal(harness.store.has(url), false);
});

test("private and no-store page responses are never added to the offline cache", async () => {
  for (const cacheControl of ["private, max-age=60", "no-store"]) {
    const harness = createHarness(async () => new Response("private page", {
      status: 200, headers: { "Cache-Control": cacheControl }
    }));
    const url = "https://app.example/private-page";
    const result = await harness.dispatchFetch(url, { mode: "navigate" });
    assert.equal(result.response.status, 200);
    assert.equal(harness.store.has(url), false);
  }
});

test("same-origin public application shell assets can be cached and used as an offline fallback", async () => {
  let online = true;
  const harness = createHarness(async () => {
    if (!online) throw new Error("offline");
    return new Response("<main>App shell</main>", {
      status: 200, headers: { "Cache-Control": "public, max-age=60" }
    });
  });
  const url = "https://app.example/index.html";
  const first = await harness.dispatchFetch(url, { mode: "navigate" });
  assert.equal(await first.response.text(), "<main>App shell</main>");
  assert.equal(harness.store.has(url), true);

  online = false;
  const second = await harness.dispatchFetch(url, { mode: "navigate" });
  assert.equal(second.response.status, 200);
  assert.equal(await second.response.text(), "<main>App shell</main>");
});

test("cross-origin requests and non-GET requests are left to the browser network stack", async () => {
  const harness = createHarness(async () => new Response("unused"));
  const external = await harness.dispatchFetch("https://cdn.example/library.js");
  assert.equal(external.handled, false);
  const post = await harness.dispatchFetch("https://app.example/api/auth/login", { method: "POST" });
  assert.equal(post.handled, false);
});

test("activation removes old service-worker caches and claims controlled clients", async () => {
  const harness = createHarness(async () => new Response("unused"));
  let activationPromise;
  harness.listeners.get("activate")({ waitUntil(promise) { activationPromise = Promise.resolve(promise); } });
  await activationPromise;
  assert.equal(harness.cacheNames.has("old-app-cache"), false);
  assert.equal(harness.clients.claimed, true);
});
