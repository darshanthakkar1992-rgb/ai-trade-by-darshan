
"use strict";

const CACHE_NAME = "ai-trade-darshan-v172";

const FILES_TO_CACHE = [
  "./",
  "./index.html",
  "./manifest.json",
  "./market-calendar.js?v=20261216-19",
  "./script.js?v=20261221-03",
  "./dashboard-market-levels.js?v=20261219-01",
  "./dashboard-layout.js?v=20261221-06",
  "./market-math.js?v=20261218-06",
  "./multi-market-config.js?v=20261216-11",
  "./multi-market-scanner.js?v=20261218-36",
  "./multi-index-price-action.js?v=20261216-11",
  "./multi-index-breadth.js?v=20261216-11",
  "./multi-index-option-engine.js?v=20261216-11",
  "./multi-index-paper-trading.js?v=20261219-01",
  "./styles.css?v=20261221-08",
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
      .then(keys => Promise.all(keys
        .filter(key => key !== CACHE_NAME)
        .map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const apiPath = url.pathname.startsWith("/api/");
  const privatePath = url.pathname.startsWith("/owner/") ||
    url.pathname.startsWith("/auth/") ||
    url.pathname.startsWith("/session/");
  if (apiPath || privatePath) return;

  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(() => caches.match("./index.html")));
    return;
  }

  event.respondWith(
    caches.match(request).then(cached => cached || fetch(request).then(response => {
      if (response.ok && response.type === "basic") {
        const copy = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
      }
      return response;
    }))
  );
});
