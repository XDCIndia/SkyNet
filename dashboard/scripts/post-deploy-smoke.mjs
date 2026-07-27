#!/usr/bin/env node
// Post-deploy asset smoke check (#776).
//
// After a build+restart, verify the pages we serve actually render and that
// every static chunk their HTML references resolves. This is exactly the
// class of failure that caused the /peers outage: a `next start` process
// serving HTML from an old build while `.next/static` was replaced by a
// newer one, so any chunk whose content hash changed 400'd.
//
// Usage:
//   node scripts/post-deploy-smoke.mjs [baseUrl] [page...]
//   node scripts/post-deploy-smoke.mjs http://127.0.0.1:3005
//   node scripts/post-deploy-smoke.mjs https://skynet.xdcindia.com /peers /nodes
//
// No dependencies beyond the global `fetch` (Node 18+).

const DEFAULT_BASE_URL = 'http://127.0.0.1:3005';
const DEFAULT_PAGES = ['/', '/peers', '/nodes', '/stats'];

const CHUNK_PATTERN = /\/_next\/static\/[^"'\s)]+\.js/g;

const FETCH_TIMEOUT_MS = 15_000;

function parseArgs(argv) {
  const args = argv.slice(2);
  let baseUrl = DEFAULT_BASE_URL;
  let pages = DEFAULT_PAGES;

  if (args.length > 0) {
    baseUrl = args[0];
    if (args.length > 1) {
      pages = args.slice(1);
    }
  }

  // Strip a trailing slash so `${baseUrl}${path}` never double-slashes.
  baseUrl = baseUrl.replace(/\/+$/, '');

  return { baseUrl, pages };
}

async function fetchWithTimeout(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Extracts every unique /_next/static/...js URL referenced in `html`. */
function extractChunkUrls(html) {
  const matches = html.match(CHUNK_PATTERN) ?? [];
  return Array.from(new Set(matches));
}

async function checkPage(baseUrl, page) {
  const failures = [];
  const pageUrl = `${baseUrl}${page}`;

  let res;
  let html = '';
  try {
    res = await fetchWithTimeout(pageUrl);
    html = await res.text();
  } catch (err) {
    failures.push(`FAIL ${page}: request error (${err.message})`);
    return { failures, chunkCount: 0 };
  }

  if (res.status !== 200) {
    failures.push(`FAIL ${page}: expected HTTP 200, got ${res.status}`);
    // Still worth trying to check any chunks referenced in whatever body
    // came back, but there usually won't be any useful markup on a non-200.
  }

  const chunkUrls = extractChunkUrls(html);

  for (const chunkPath of chunkUrls) {
    const chunkUrl = `${baseUrl}${chunkPath}`;
    try {
      const chunkRes = await fetchWithTimeout(chunkUrl);
      if (chunkRes.status !== 200) {
        failures.push(`FAIL ${chunkPath} (referenced by ${page}): HTTP ${chunkRes.status}`);
      }
    } catch (err) {
      failures.push(`FAIL ${chunkPath} (referenced by ${page}): request error (${err.message})`);
    }
  }

  return { failures, chunkCount: chunkUrls.length };
}

async function main() {
  const { baseUrl, pages } = parseArgs(process.argv);

  console.log(`post-deploy-smoke: checking ${pages.length} page(s) against ${baseUrl}`);

  const allFailures = [];
  let totalChunks = 0;

  for (const page of pages) {
    const { failures, chunkCount } = await checkPage(baseUrl, page);
    totalChunks += chunkCount;
    allFailures.push(...failures);
  }

  if (allFailures.length > 0) {
    console.error(`\n${allFailures.length} FAILURE(S):`);
    for (const failure of allFailures) {
      console.error(`  ${failure}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `PASS: ${pages.length} page(s) returned 200 and all ${totalChunks} referenced static chunk(s) returned 200`
  );
}

main().catch((err) => {
  console.error(`post-deploy-smoke: unexpected error: ${err.stack || err.message}`);
  process.exitCode = 1;
});
