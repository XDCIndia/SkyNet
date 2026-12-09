'use client';

import { useEffect } from 'react';

export function ServiceWorkerRegistration() {
  useEffect(() => {
    if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
      // Version the worker URL by build SHA so each deploy registers a fresh
      // worker, whose activate() purges the previous build's cache. Without
      // this the fixed cache name served stale assets until a hard refresh.
      const sha = process.env.NEXT_PUBLIC_BUILD_SHA || 'dev';
      navigator.serviceWorker.register(`/sw.js?v=${sha}`)
        .then((registration) => {
          // Check for updates on page load
          registration.addEventListener('updatefound', () => {
            const newWorker = registration.installing;
            if (newWorker) {
              newWorker.addEventListener('statechange', () => {
                if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                  // New content is available; the UI can listen for the
                  // controllerchange event to prompt for refresh.
                }
              });
            }
          });
        })
        .catch(() => {
          // Registration failures are intentionally silent in production.
        });
    }
  }, []);

  return null;
}
