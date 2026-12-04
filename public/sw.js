const CACHE_PREFIX = "naveen-jewellers";
const STATIC_CACHE = `${CACHE_PREFIX}-static-v5`;
const PRODUCT_IMAGE_CACHE = `${CACHE_PREFIX}-product-images-v2`;
const PRODUCT_IMAGE_TIMESTAMP_CACHE = `${CACHE_PREFIX}-product-image-times-v2`;
const PRODUCT_IMAGE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const PRODUCT_IMAGE_MAX_ENTRIES = 300;
const APP_SHELL_URL = "/";
const OFFLINE_URL = "/offline.html";
const PRECACHE_URLS = [
  APP_SHELL_URL,
  OFFLINE_URL,
  "/manifest.webmanifest",
  "/njd-logo-icon.png",
  "/naveen-jewellers-logo.png",
  "/naveen-jewellers-invoice-template.jpg",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
];

async function trimProductImageCaches(imageCache, timestampCache) {
  try {
    const keys = await imageCache.keys();
    if (keys.length <= PRODUCT_IMAGE_MAX_ENTRIES) return;
    const entries = await Promise.all(
      keys.map(async (request) => {
        const timestampResponse = await timestampCache.match(request);
        const timestamp = timestampResponse
          ? Number(await timestampResponse.text())
          : 0;
        return { request, timestamp };
      }),
    );
    entries.sort((left, right) => left.timestamp - right.timestamp);
    for (const entry of entries.slice(0, keys.length - PRODUCT_IMAGE_MAX_ENTRIES)) {
      await imageCache.delete(entry.request);
      await timestampCache.delete(entry.request);
    }
  } catch (error) {
    console.warn("Could not trim the offline product image cache.", error);
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(STATIC_CACHE)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                key.startsWith(CACHE_PREFIX) &&
                key !== STATIC_CACHE &&
                key !== PRODUCT_IMAGE_CACHE &&
                key !== PRODUCT_IMAGE_TIMESTAMP_CACHE,
            )
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  const payload = event.data;
  if (!payload || payload.type !== "CACHE_URLS" || !Array.isArray(payload.urls)) return;
  event.waitUntil(
    (async () => {
      const cache = await caches.open(STATIC_CACHE);
      const uniqueUrls = [...new Set(payload.urls)].filter((rawUrl) => {
        try {
          const parsed = new URL(String(rawUrl), self.location.origin);
          return (
            parsed.origin === self.location.origin &&
            (parsed.pathname === APP_SHELL_URL ||
              parsed.pathname.startsWith("/_next/static/") ||
              parsed.pathname === "/_next/image")
          );
        } catch {
          return false;
        }
      });
      await Promise.all(
        uniqueUrls.map(async (assetUrl) => {
          try {
            const existing = await cache.match(assetUrl);
            if (existing) return;
            const response = await fetch(assetUrl);
            if (response.ok && (response.type === "basic" || response.type === "cors")) {
              await cache.put(assetUrl, response.clone());
            }
          } catch {
            // Ignore failed background precache attempts.
          }
        }),
      );
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  const isPublicProductImage =
    request.destination === "image" &&
    url.protocol === "https:" &&
    url.pathname.startsWith("/storage/v1/object/public/product-images/") &&
    !url.searchParams.has("token") &&
    !request.headers.has("authorization");

  if (isPublicProductImage) {
    event.respondWith(
      (async () => {
        let imageCache = null;
        let timestampCache = null;
        let cachedResponse = null;
        try {
          [imageCache, timestampCache] = await Promise.all([
            caches.open(PRODUCT_IMAGE_CACHE),
            caches.open(PRODUCT_IMAGE_TIMESTAMP_CACHE),
          ]);
          cachedResponse = await imageCache.match(request);
          const timestampResponse = await timestampCache.match(request);
          const cachedAt = timestampResponse
            ? Number(await timestampResponse.text())
            : 0;
          if (
            !cachedAt ||
            cachedAt > Date.now() ||
            Date.now() - cachedAt > PRODUCT_IMAGE_MAX_AGE_MS
          ) {
            if (cachedResponse) await imageCache.delete(request);
            await timestampCache.delete(request);
            cachedResponse = null;
          }
        } catch (error) {
          console.warn("Could not read the offline product image cache.", error);
          imageCache = null;
          timestampCache = null;
          cachedResponse = null;
        }

        try {
          const response = await fetch(request, { credentials: "omit" });
          if (
            response.status === 200 &&
            response.type === "cors" &&
            (response.headers.get("content-type") || "").startsWith("image/")
          ) {
            if (imageCache && timestampCache) {
              try {
                await imageCache.put(request, response.clone());
                await timestampCache.put(
                  request,
                  new Response(String(Date.now()), {
                    headers: { "content-type": "text/plain" },
                  }),
                );
                await trimProductImageCaches(imageCache, timestampCache);
              } catch (error) {
                console.warn(
                  "Product image loaded but could not be cached for offline use.",
                  error,
                );
              }
            }
          } else if (imageCache && timestampCache) {
            try {
              await Promise.all([
                imageCache.delete(request),
                timestampCache.delete(request),
              ]);
            } catch (error) {
              console.warn("Could not invalidate a stale product image.", error);
            }
          }
          return response;
        } catch (error) {
          console.warn(
            "Could not fetch a public product image; using its offline copy if available.",
            error,
          );
          return cachedResponse || Response.error();
        }
      })(),
    );
    return;
  }

  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          const isGenericAppShell =
            url.pathname === APP_SHELL_URL &&
            !url.search &&
            response.ok &&
            response.type === "basic" &&
            (response.headers.get("content-type") || "").includes("text/html");
          if (isGenericAppShell) {
            const cache = await caches.open(STATIC_CACHE);
            await cache.put(APP_SHELL_URL, response.clone());
          }
          return response;
        } catch {
          if (url.pathname === APP_SHELL_URL) {
            const appShell = await caches.match(APP_SHELL_URL);
            if (appShell) return appShell;
          }
          const offlinePage = await caches.match(OFFLINE_URL);
          return offlinePage || Response.error();
        }
      })(),
    );
    return;
  }

  const isBrandAsset =
    url.pathname === "/manifest.webmanifest" ||
    url.pathname === "/njd-logo-icon.png" ||
    url.pathname === "/naveen-jewellers-logo.png" ||
    url.pathname === "/naveen-jewellers-invoice-template.jpg" ||
    url.pathname === "/icons/icon-192.png" ||
    url.pathname === "/icons/icon-512.png";
  const isNextStaticAsset =
    url.pathname.startsWith("/_next/static/") ||
    url.pathname === "/_next/image";
  if (!isBrandAsset && !isNextStaticAsset) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(STATIC_CACHE);
      const cachedResponse = await cache.match(request);

      if (cachedResponse && (isBrandAsset || url.pathname === "/_next/image" || /\bimmutable\b/i.test(cachedResponse.headers.get("cache-control") || ""))) {
        return cachedResponse;
      }

      try {
        const response = await fetch(request);
        if (response.ok && response.type === "basic") {
          await cache.put(request, response.clone());
        }
        return response;
      } catch {
        return cachedResponse || Response.error();
      }
    })(),
  );
});
