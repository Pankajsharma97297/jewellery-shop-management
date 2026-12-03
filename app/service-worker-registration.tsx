"use client";

import { useEffect } from "react";

let registrationPromise: Promise<ServiceWorkerRegistration> | null = null;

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

    void registerServiceWorker().catch((error: unknown) => {
      console.error("Could not register the Naveen Jewellers service worker.", error);
    });
  }, []);

  return null;
}
