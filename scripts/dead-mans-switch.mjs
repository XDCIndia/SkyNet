#!/usr/bin/env node
/**
 * Dead man's switch for SkyNet itself (#690) — who watches the watcher.
 *
 * SkyNet's in-process alerting cannot fire when SkyNet itself is down, so
 * this probe is designed to run OUTSIDE the SkyNet host — an external cron
 * job (e.g. every 5 minutes), a GitHub Actions schedule, or a second machine:
 *
 *   SKYNET_HEALTH_URL=https://skynet.example.com/api/v1/health \
 *     DEAD_MANS_SWITCH_WEBHOOK_URL=https://hooks.slack.com/services/XXX \
 *     node scripts/dead-mans-switch.mjs
 *
 * Behaviour:
 *   - Fetches the public health beacon with a hard timeout.
 *   - SkyNet is "dark" when the beacon is unreachable, returns HTTP >= 500,
 *     or reports status "down".
 *   - When darkness persists for >= DEAD_MANS_WINDOW_SECONDS (tracked across
 *     runs via a small state file), a single alert is POSTed to the webhook
 *     (Slack/Discord-compatible { text } JSON). A recovery notice is sent
 *     when the beacon comes back after an alert.
 *   - Without DEAD_MANS_SWITCH_WEBHOOK_URL the script only logs and uses
 *     exit codes — pair it with any cron mailer or `healthchecks.io`-style
 *     dead-man service (point it at this script's exit status).
 *
 * Env:
 *   SKYNET_HEALTH_URL              beacon URL (default http://localhost:3005/api/v1/health)
 *   DEAD_MANS_SWITCH_WEBHOOK_URL   alert webhook (optional)
 *   DEAD_MANS_WINDOW_SECONDS       dark time before alerting (default 900)
 *   DEAD_MANS_STATE_FILE           state file path (default /tmp/skynet-dead-mans-switch.json)
 *   DEAD_MANS_TIMEOUT_MS           beacon fetch timeout (default 10000)
 *
 * Exit codes:
 *   0  beacon healthy (or recovered)
 *   1  dark, but still inside the grace window
 *   2  dark and alert fired (or webhook delivery failed while alerting)
 */

import fs from 'node:fs';

const HEALTH_URL = process.env.SKYNET_HEALTH_URL || 'http://localhost:3005/api/v1/health';
const WEBHOOK_URL = process.env.DEAD_MANS_SWITCH_WEBHOOK_URL || '';
const WINDOW_SECONDS = parseInt(process.env.DEAD_MANS_WINDOW_SECONDS || '900', 10);
const STATE_FILE = process.env.DEAD_MANS_STATE_FILE || '/tmp/skynet-dead-mans-switch.json';
const TIMEOUT_MS = parseInt(process.env.DEAD_MANS_TIMEOUT_MS || '10000', 10);

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { darkSince: null, alerted: false, lastError: null };
  }
}

function saveState(state) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state));
  } catch (err) {
    console.error(`[dead-mans-switch] failed to write state file ${STATE_FILE}: ${err.message}`);
  }
}

async function probeBeacon() {
  try {
    const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status >= 500) return { dark: true, reason: `beacon HTTP ${res.status}` };
    const body = await res.json().catch(() => null);
    if (body?.status === 'down') return { dark: true, reason: 'beacon reports status=down', body };
    return { dark: false, body };
  } catch (err) {
    return { dark: true, reason: `beacon unreachable: ${err.message}` };
  }
}

async function sendWebhook(text) {
  if (!WEBHOOK_URL) {
    console.log(`[dead-mans-switch] (no webhook configured) ${text}`);
    return true;
  }
  try {
    const res = await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error(`[dead-mans-switch] webhook HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[dead-mans-switch] webhook delivery failed: ${err.message}`);
    return false;
  }
}

const state = loadState();
const probe = await probeBeacon();

if (!probe.dark) {
  if (state.alerted) {
    await sendWebhook(`✅ SkyNet recovered — ${HEALTH_URL} is responding again (status=${probe.body?.status ?? 'ok'}).`);
  } else {
    console.log(`[dead-mans-switch] ok: status=${probe.body?.status ?? 'unknown'} lag=${probe.body?.chain?.lag_seconds ?? '?'}s`);
  }
  saveState({ darkSince: null, alerted: false, lastError: null });
  process.exit(0);
}

// Dark path.
const now = Date.now();
const darkSince = state.darkSince ?? now;
const darkSeconds = Math.round((now - darkSince) / 1000);
console.error(`[dead-mans-switch] DARK for ${darkSeconds}s (window ${WINDOW_SECONDS}s): ${probe.reason}`);

if (darkSeconds >= WINDOW_SECONDS) {
  let webhookOk = true;
  if (!state.alerted) {
    webhookOk = await sendWebhook(
      `🚨 SkyNet is DARK — no healthy response from ${HEALTH_URL} for ${Math.round(darkSeconds / 60)}m ` +
      `(threshold ${Math.round(WINDOW_SECONDS / 60)}m). Last probe: ${probe.reason}. ` +
      `The watcher is down; node alerting may be silently broken.`
    );
  }
  saveState({ darkSince, alerted: state.alerted || webhookOk, lastError: probe.reason });
  process.exit(2);
}

saveState({ darkSince, alerted: state.alerted, lastError: probe.reason });
process.exit(1);
