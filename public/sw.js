/* eslint-disable no-restricted-globals */
// Offline-First Service Worker for Huck (PWA / Android WebAPK / iOS Home Screen)
// Intercepts all navigation and asset requests so the game launches 100% offline
// without ever showing "You're Offline Right Now! Not Accessible / Try Again".

const CACHE_NAME = "huck-offline-cache-v3";

const CORE_ASSETS = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/huck-logo.png",
  "/favicon.png",
  "/pwa-192x192.png",
  "/pwa-512x512.png",
  "/pwa-maskable-512x512.png",
  "/apple-touch-icon.png",
  "/assets/game/mage-sprite-8.png",
  "/assets/game/bg.jpg",
  "/assets/aistudio/file_0000000064788211b026958429f3b45f_db302658.png",
];

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const url of CORE_ASSETS) {
        try {
          const response = await fetch(url, { cache: "reload" });
          if (response && response.ok) {
            await cache.put(url, response.clone());
          }
        } catch (_err) {
          // Ignore individual asset failure during initial install
        }
      }
      // Also inspect the main page to cache its JS/CSS script tags immediately
      try {
        const indexRes = await cache.match("/index.html") || await cache.match("/");
        if (indexRes) {
          const html = await indexRes.clone().text();
          const assetMatches = html.matchAll(/(?:src|href)=["'](\/[^"']+\.(?:js|tsx|ts|css|png|jpg|svg|webmanifest))["']/g);
          for (const match of assetMatches) {
            const assetUrl = match[1];
            try {
              const assetRes = await fetch(assetUrl);
              if (assetRes && assetRes.ok) {
                await cache.put(assetUrl, assetRes.clone());
              }
            } catch (_e) {
              // ignore
            }
          }
        }
      } catch (_e) {
        // ignore
      }
    })
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
          return Promise.resolve();
        })
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") {
    return;
  }

  const url = new URL(req.url);

  // Only handle same-origin requests
  if (url.origin !== self.location.origin) {
    return;
  }

  // 1. Navigation requests (opening the WebApp / PWA from home screen offline)
  if (req.mode === "navigate" || req.destination === "document") {
    event.respondWith(
      (async () => {
        try {
          const networkRes = await fetch(req);
          if (networkRes && networkRes.ok) {
            const cache = await caches.open(CACHE_NAME);
            cache.put("/", networkRes.clone());
            cache.put("/index.html", networkRes.clone());
            return networkRes;
          }
        } catch (_err) {
          // Offline: serve from cache immediately
        }
        const cache = await caches.open(CACHE_NAME);
        const cachedIndex =
          (await cache.match(req)) ||
          (await cache.match("/index.html")) ||
          (await cache.match("/"));
        if (cachedIndex) {
          return cachedIndex;
        }
        return new Response(
          "<!DOCTYPE html><html><head><meta charset='utf-8'><title>Huck</title></head><body style='background:#000;color:#0f0;font-family:monospace;padding:20px'>Loading Huck Offline...</body></html>",
          { headers: { "Content-Type": "text/html" } }
        );
      })()
    );
    return;
  }

  // 2. Static assets (JS, CSS, Sprites, Background, Logo, Manifest) -> Cache-First with background update
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(req, { ignoreSearch: true });
      if (cached) {
        // Refresh cache in background when online
        fetch(req)
          .then((netRes) => {
            if (netRes && netRes.ok) {
              cache.put(req, netRes.clone());
            }
          })
          .catch(() => {});
        return cached;
      }

      try {
        const netRes = await fetch(req);
        if (netRes && netRes.ok) {
          cache.put(req, netRes.clone());
        }
        return netRes;
      } catch (_err) {
        // Fallback if offline and not in cache
        return new Response("", { status: 200 });
      }
    })()
  );
});
