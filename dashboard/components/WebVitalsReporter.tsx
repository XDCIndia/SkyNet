'use client';

/**
 * WebVitalsReporter — client-side RUM via web-vitals (#141)
 *
 * Captures FCP, LCP, CLS, INP, TTFB and ships them to /api/v1/rum
 * via navigator.sendBeacon (non-blocking, survives page unload).
 *
 * Mount once in app/layout.tsx inside the <body>. The component renders
 * nothing visible — it is a pure side-effect component.
 */

import { useEffect } from 'react';
import type { Metric } from 'web-vitals';

/** #692: stable per-tab session id so RUM events can be correlated. */
function getSessionId(): string {
  try {
    let id = sessionStorage.getItem('skynet.rum.session');
    if (!id) {
      id = crypto.randomUUID();
      sessionStorage.setItem('skynet.rum.session', id);
    }
    return id;
  } catch {
    return '';
  }
}

function sendToRum(metric: Metric): void {
  const payload = JSON.stringify({
    name: metric.name,
    value: metric.value,
    rating: metric.rating,
    delta: metric.delta,
    id: metric.id,
    navigationType: metric.navigationType,
    // #692: page + session for the persisted RUM panel (/api/v1/rum).
    page: window.location.pathname,
    sessionId: getSessionId(),
  });

  // sendBeacon is fire-and-forget; falls back to fetch if unavailable
  if (navigator.sendBeacon) {
    navigator.sendBeacon('/api/v1/rum', new Blob([payload], { type: 'application/json' }));
  } else {
    fetch('/api/v1/rum', {
      method: 'POST',
      body: payload,
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
    }).catch(() => {/* swallow — RUM is non-critical */});
  }
}

export function WebVitalsReporter(): null {
  useEffect(() => {
    // Dynamic import keeps web-vitals out of the critical SSR path
    import('web-vitals').then(({ onFCP, onLCP, onCLS, onINP, onTTFB }) => {
      onFCP(sendToRum);
      onLCP(sendToRum);
      onCLS(sendToRum);
      onINP(sendToRum);
      onTTFB(sendToRum);
    }).catch(() => {/* non-critical */});
  }, []);

  return null;
}
