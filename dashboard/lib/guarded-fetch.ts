/**
 * Guarded egress fetch for node-/operator-supplied URLs (#965).
 *
 * lib/public-host.ts already screens node-supplied `host`/`rpcUrl` values at
 * WRITE time (hostValidationError / webhookUrlValidationError — #460, #548)
 * and offers a resolve-time re-check (resolveTimeHostError — #605) that
 * lib/collector.ts calls before polling registered nodes. That re-check
 * exists precisely because a hostname that was safe when it was registered
 * can resolve to a private/loopback/link-local/metadata address by the time
 * it is actually fetched — DNS TTLs are short and attacker-controlled DNS
 * can rebind on demand. Checking the string once at registration does not
 * close that gap.
 *
 * The #965 triage found ~77 `fetch(...)` call sites across lib/ and
 * app/api/ that hand an already-screened database value straight to
 * `fetch()` without repeating that check at the moment of the actual
 * network call. This module is the single place that re-check should live
 * so every converted call site shares one implementation instead of each
 * hand-rolling its own copy (and drifting).
 *
 * guardedFetch():
 *   1. Parses the URL and re-runs resolveTimeHostError() against its
 *      hostname RIGHT BEFORE the network call — closing the
 *      registration-time-vs-fetch-time TOCTOU window as tightly as a
 *      same-process check can.
 *   2. Refuses to follow redirects (`redirect: 'manual'`, non-overridable)
 *      and treats a 3xx response as a refusal — a node-supplied host must
 *      not be allowed to 302 to an internal address and have `fetch`
 *      transparently follow it there (#605).
 *   3. Logs every refusal loudly and attributably (which host, why) via
 *      lib/logger — a blocked fetch must never look like an ordinary
 *      network failure to whoever reads the logs later.
 *
 * Residual — DNS rebinding is REDUCED, not eliminated: resolveTimeHostError()
 * resolves the hostname, decides it is safe, and then hands the ORIGINAL
 * URL STRING to `fetch()`, which re-resolves the name itself and connects
 * to whatever that second lookup returns. An attacker whose DNS answers a
 * safe address on the first lookup (ours) and a private/metadata address on
 * the second (fetch's, moments later) still wins. Fully closing that
 * requires connecting to the specific IP address our lookup already
 * approved — e.g. via `net.connect`/a custom `dispatcher` (undici) pinned
 * to that address with the original Host header preserved — which is a
 * meaningfully larger change than wrapping `fetch()`. This helper does not
 * do that; it only shrinks the race window to "time between our DNS lookup
 * and fetch's own DNS lookup" instead of "time between node registration and
 * every subsequent poll", which is the same trade-off resolveTimeHostError()
 * already made for lib/collector.ts. Flagged here rather than implied away.
 */

import { resolveTimeHostError } from './public-host';
import { logger } from './logger';

export class GuardedFetchRefusedError extends Error {
  constructor(
    public readonly url: string,
    public readonly hostname: string,
    public readonly reason: string
  ) {
    super(`guardedFetch refused ${hostname}: ${reason}`);
    this.name = 'GuardedFetchRefusedError';
  }
}

export interface GuardedFetchOptions extends RequestInit {
  /**
   * Short human-readable label for what's being fetched (e.g. a node id/name
   * or sink name) — included in the refusal log line so a refusal is
   * attributable to a specific record, not just "some fetch failed".
   */
  context?: string;
}

/**
 * fetch() for node-/operator-supplied URLs, with resolve-time SSRF
 * screening and a hard no-redirect policy. Throws GuardedFetchRefusedError
 * (never returns a Response) when the host is unsafe — callers get a
 * clearly-attributable, loud failure instead of silent empty data.
 *
 * Callers MUST NOT pass `redirect` — it is always forced to 'manual' here.
 */
export async function guardedFetch(url: string, init: GuardedFetchOptions = {}): Promise<Response> {
  const { context, ...rest } = init;
  const label = context ? ` (${context})` : '';

  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    logger.warn(`guardedFetch refused invalid URL${label}`, { url });
    throw new GuardedFetchRefusedError(url, url, 'not a valid URL');
  }

  const reason = await resolveTimeHostError(hostname);
  if (reason) {
    logger.warn(`guardedFetch refused fetch to "${hostname}"${label}: ${reason}`, { url, hostname, reason, context });
    throw new GuardedFetchRefusedError(url, hostname, reason);
  }

  const response = await fetch(url, { ...rest, redirect: 'manual' });

  if (response.status >= 300 && response.status < 400) {
    const redirectReason = `refused HTTP ${response.status} redirect from node-supplied host`;
    logger.warn(`guardedFetch refused redirect from "${hostname}"${label}: HTTP ${response.status}`, {
      url,
      hostname,
      status: response.status,
      context,
    });
    throw new GuardedFetchRefusedError(url, hostname, redirectReason);
  }

  return response;
}
