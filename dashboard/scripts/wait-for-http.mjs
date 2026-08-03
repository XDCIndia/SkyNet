#!/usr/bin/env node
/**
 * wait-for-http.mjs
 *
 * #985 — fixes the CI "readiness loop never fails" gap: ci.yml's a11y-axe
 * and lighthouse-ci jobs used to poll the freshly-started dashboard with a
 * plain `for i in $(seq 1 30); do curl ...; done` shell loop that had no
 * failure path — if the dashboard never came up, the loop simply ran out of
 * iterations and the step still exited 0, so Playwright/Lighthouse would
 * then run against a dead server and fail with a confusing, unrelated error
 * (or hang until the job timeout) instead of a clear "server never started"
 * message right where the real problem is.
 *
 * This script polls a URL until it responds or the attempt budget is
 * exhausted, and in the latter case exits non-zero with a clear message —
 * making "the app didn't come up" a real, first-class CI failure.
 *
 * Usage:
 *   node scripts/wait-for-http.mjs <url> [maxAttempts] [intervalSeconds]
 *
 * Defaults: maxAttempts=30, intervalSeconds=2 (matches the previous shell
 * loop's timing, so this is a drop-in behavioral fix, not a retiming).
 */

const [, , url, maxAttemptsArg, intervalSecondsArg] = process.argv;

if (!url) {
  console.error('usage: node scripts/wait-for-http.mjs <url> [maxAttempts] [intervalSeconds]');
  process.exit(1);
}

const maxAttempts = Number.parseInt(maxAttemptsArg ?? '30', 10);
const intervalSeconds = Number.parseInt(intervalSecondsArg ?? '2', 10);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      // Any HTTP response (even a 404/500) means something is listening and
      // routing — that's "up" for readiness-gate purposes. A hung connect
      // or refused connection throws instead, which we treat as not-ready.
      if (res) {
        console.log(`[wait-for-http] ${url} is up (attempt ${attempt}/${maxAttempts}, status ${res.status}).`);
        return 0;
      }
    } catch {
      // not ready yet — fall through to retry
    }
    console.log(`[wait-for-http] waiting for ${url}... (${attempt}/${maxAttempts})`);
    if (attempt < maxAttempts) {
      await sleep(intervalSeconds * 1000);
    }
  }

  console.error(
    `::error::[wait-for-http] ${url} never became ready after ${maxAttempts} attempts ` +
      `(~${maxAttempts * intervalSeconds}s). Failing instead of silently continuing.`
  );
  return 1;
}

main().then((code) => process.exit(code));
