
"use strict";

const CACHE_NAME = "ai-trade-darshan-v71";

const FILES_TO_CACHE = [
  "./",
  "./index.html",
  "./manifest.json",
  "./script.js",
  "./market-math.js",
  "./multi-market-config.js",
  "./multi-market-scanner.js",
  "./multi-index-price-action.js",
  "./multi-index-breadth.js",
  "./multi-index-option-engine.js",
  "./styles.css",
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

self.addEventListener("fetch", event => {
  if (event.request.method !== "GET") return;

  const url = new URL(event.request.url);

  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(event.request)
      .then(response => {
        if (response && response.ok) {
          const copy = response.clone();

          caches.open(CACHE_NAME)
            .then(cache => cache.put(event.request, copy));
        }

        return response;
      })
      .catch(() =>
        caches.match(event.request).then(cached => {
          if (cached) return cached;

          if (event.request.mode === "navigate") {
            return caches.match("./index.html");
          }

          return new Response("Offline - Please reconnect.", {
            status: 503,
            headers: {
              "Content-Type": "text/plain"
            }
          });
        })
      )
  );
});
