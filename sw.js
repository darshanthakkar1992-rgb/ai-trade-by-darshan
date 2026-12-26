
"use strict";

const CACHE_NAME = "ai-trade-darshan-v232";

const FILES_TO_CACHE = [
  "./",
  "./index.html",
  "./manifest.json",
  "./market-calendar.js?v=20261216-19",
  "./chart-engine.js?v=20261226-01",
  "./script.js?v=20261226-chart-01",
  "./dashboard-market-levels.js?v=20261219-01",
  "./dashboard-layout.js?v=20261226-03",
  "./market-math.js?v=20261223-01",
  "./multi-market-config.js?v=20261216-11",
  "./multi-market-scanner.js?v=20261224-03",
  "./multi-index-price-action.js?v=20261222-12",
  "./multi-index-breadth.js?v=20261216-11",
  "./multi-index-option-engine.js?v=20261222-13",
  "./multi-index-paper-trading.js?v=20261225-05",
  "./styles.css?v=20261226-chart-01",
  "./icon-192.png",
  "./icon-512.png"
];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(FILES_TO_CACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys =>
        Promise.all(
          keys
            .filter(key => key !== CACHE_NAME)
            .map(key => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const notificationId = event.notification.data?.notificationId || "";
    const target = notificationId ? "./?notificationId=" + encodeURIComponent(notificationId) : "./";
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if ("focus" in client) {
        if (notificationId && "navigate" in client) await client.navigate(target);
        return client.focus();
      }
    }
    if (self.clients.openWindow) return self.clients.openWindow(target);
    return undefined;
  })());
});

self.addEventListener("fetch", event => {
  if (event.request.method !== "GET") return;

  const url = new URL(event.request.url);

  if (url.origin !== self.location.origin) return;

  // Market APIs, health and authentication responses are network-only.
  // Never serve an old quote, candle, option chain or breadth snapshot offline.
  if (url.pathname.startsWith("/api/") || url.pathname === "/health") {
    event.respondWith(
      fetch(event.request).catch(() => new Response(
        JSON.stringify({ ok: false, error: "LIVE_DATA_UNAVAILABLE_OFFLINE" }),
        {
          status: 503,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store"
          }
        }
      ))
    );
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then(response => {
        const cacheControl = response.headers.get("Cache-Control") || "";
        const responseUrl = response.url || event.request.url;
        if (response.ok &&
            !/no-store|private/i.test(cacheControl) &&
            new URL(responseUrl).origin === self.location.origin) {
          const copy = response.clone();
          event.waitUntil(
            caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy))
          );
        }
        return response;
      })
      .catch(() =>
        caches.match(event.request).then(cached => {
          if (cached) return cached;
          if (event.request.mode === "navigate") return caches.match("./index.html");
          return new Response("Offline - Please reconnect.", {
            status: 503,
            headers: { "Content-Type": "text/plain" }
          });
        })
      )
  );
});
