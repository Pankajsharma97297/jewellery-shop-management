"use client";

import { useEffect } from "react";

let registrationPromise: Promise<ServiceWorkerRegistration> | null = null;

function collectPageAssetUrls(): string[] {
  const urls = new Set<string>([window.location.origin + "/"]);
  for (const el of document.querySelectorAll("script[src], link[href], img[src]")) {
    const raw = el.getAttribute("src") ?? el.getAttribute("href");
    if (!raw) continue;
    try {
      const parsed = new URL(raw, window.location.origin);
      if (
        parsed.origin === window.location.origin &&
        (parsed.pathname === "/" ||
          parsed.pathname.startsWith("/_next/static/") ||
          parsed.pathname === "/_next/image")
      ) {
        urls.add(parsed.href);
      }
    } catch {
      // Ignore invalid URLs.
    }
  }
  if (typeof performance !== "undefined" && typeof performance.getEntriesByType === "function") {
    for (const entry of performance.getEntriesByType("resource")) {
      try {
        const parsed = new URL(entry.name, window.location.origin);
        if (
          parsed.origin === window.location.origin &&
          (parsed.pathname.startsWith("/_next/static/") || parsed.pathname === "/_next/image")
        ) {
          urls.add(parsed.href);
        }
      } catch {
        // Ignore invalid URLs.
      }
    }
  }
  return [...urls];
}

function registerServiceWorker(): Promise<ServiceWorkerRegistration> {
  if (!registrationPromise) {
    registrationPromise = (async () => {
      const serviceWorkerUrl = new URL("/sw.js", window.location.origin);
      const existing = await navigator.serviceWorker.getRegistration("/");

      if (existing?.active?.scriptURL === serviceWorkerUrl.href) {
        void existing.update().catch(() => {});
        return existing;
      }

      return navigator.serviceWorker.register(serviceWorkerUrl, {
        scope: "/",
        updateViaCache: "none",
      });
    })().catch((error: unknown) => {
      registrationPromise = null;
      throw error;
    });
  }

  return registrationPromise;
}

export default function ServiceWorkerRegistration() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;

    void registerServiceWorker()
      .then(async () => {
        const ready = await navigator.serviceWorker.ready;
        const worker = ready.active ?? navigator.serviceWorker.controller;
        if (worker && navigator.onLine) {
          worker.postMessage({ type: "CACHE_URLS", urls: collectPageAssetUrls() });
        }
      })
      .catch((error: unknown) => {
        console.error("Could not register the Naveen Jewellers service worker.", error);
      });
  }, []);

  return null;
}
