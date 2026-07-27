/**
 * XDC testnet spammer, scheduled stress campaigns & chaos drills (#756).
 *
 * A small, dependency-free resilience-testing core for XDC **testnet**
 * endpoints, shared by three CLIs (see docs/TESTNET-STRESS-CHAOS.md):
 *
 *   - Spammer (spec `spam-scenario/v1`): blasts pre-signed raw transactions
 *     at a target TPS. buildSpamPlan() expands a scenario into a
 *     deterministic, paced send plan — payload selection is a pure function
 *     of (scenarioId, version, seed, payloads) via the shared seeded PRNG
 *     (#462). runSpamScenario() executes the plan and emits
 *     `spam-run-result/v1`.
 *   - Stress campaigns (spec `stress-campaign/v1`): a timed phase sequence
 *     (ramp-up / hold / spike / cooldown) plus an optional recurring
 *     schedule. nextCampaignStart() / campaignStartsBetween() compute
 *     upcoming runs; runStressCampaign() drives each phase through a caller
 *     supplied spammer and scores the run when the campaign pins
 *     maxErrorRatePct.
 *   - Chaos drills (spec `chaos-drill/v1`): scripted fault injection over
 *     named RPC endpoints — apply a fault, verify the outage is observed and
 *     the remaining endpoints keep serving, heal, verify recovery. Emits
 *     `chaos-drill-result/v1` with per-step evidence. Outstanding faults are
 *     always healed on exit.
 *
 * Hard safety rule: runSpamScenario() calls eth_chainId before sending
 * anything and REFUSES to run on XDC mainnet (chainId 50) or when the chain
 * id cannot be determined. Scenarios/campaigns may pin allowedChainIds;
 * declaring 50 there is a validation error.
 *
 * Everything here is pure/injectable (fetch, clock, sleep) so it is
 * unit-testable without a live endpoint.
 */

import { percentile } from './rpc-probes';
import { seededRandom } from './seeded-random';

// ─────────────────────────────────────────────────────────────
// Spec / result versioning
// ─────────────────────────────────────────────────────────────

/** Spam-scenario spec version — bump when the scenario schema changes. */
export const SPAM_SPEC_VERSION = 'spam-scenario/v1';
/** Spam-run result schema version emitted by the spammer. */
export const SPAM_RESULT_VERSION = 'spam-run-result/v1';
/** Stress-campaign spec version. */
export const CAMPAIGN_SPEC_VERSION = 'stress-campaign/v1';
/** Campaign-run result schema version. */
export const CAMPAIGN_RESULT_VERSION = 'stress-campaign-result/v1';
/** Chaos-drill spec version. */
export const DRILL_SPEC_VERSION = 'chaos-drill/v1';
/** Chaos-drill result schema version. */
export const DRILL_RESULT_VERSION = 'chaos-drill-result/v1';

/** XDC mainnet chain id — the spammer refuses to run here under any circumstances. */
export const XDC_MAINNET_CHAIN_ID = 50;
/** XDC Apothem testnet chain id. */
export const XDC_APOTHEM_CHAIN_ID = 51;

// Guardrails so a hostile or fat-fingered scenario cannot wedge a runner.
export const MAX_SPAM_TXS = 100_000;
export const MAX_TARGET_TPS = 1_000;
export const MAX_CONCURRENCY = 256;
export const MAX_PAYLOADS = 10_000;
export const MAX_PHASES = 32;
export const MAX_PHASE_DURATION_SEC = 86_400;
export const MAX_DRILL_ENDPOINTS = 16;
export const MAX_DRILL_STEPS = 64;
export const MAX_STEP_WAIT_SEC = 3_600;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const MIN_TIMEOUT_MS = 100;
export const MAX_TIMEOUT_MS = 120_000;
/** Max distinct RPC error strings kept in a spam-run result. */
export const MAX_TOP_ERRORS = 5;

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RAW_TX_RE = /^0x[0-9a-fA-F]+$/;

// ─────────────────────────────────────────────────────────────
// Shared helpers
// ─────────────────────────────────────────────────────────────

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

function isValidHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

function sanitizeError(err: unknown, maxLen = 200): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, maxLen);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One JSON-RPC call; returns the decoded response body. Throws on transport/HTTP failure. */
async function jsonRpc(
  fetchImpl: typeof fetch,
  endpointUrl: string,
  method: string,
  params: unknown[],
  timeoutMs: number
): Promise<any> {
  const res = await fetchImpl(endpointUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data: any = await res.json().catch(() => null);
  if (!data || typeof data !== 'object') throw new Error('invalid_json');
  return data;
}

/**
 * Parse and validate the common `allowedChainIds` pin. Declaring the XDC
 * mainnet chain id (50) is always a validation error — these tools are
 * testnet-only (#756).
 */
function parseAllowedChainIds(input: unknown, label: string, errors: string[]): number[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length === 0) {
    errors.push(`${label} must be a non-empty array of chain ids`);
    return undefined;
  }
  const ids: number[] = [];
  for (const v of input) {
    if (!isInteger(v) || v < 1) {
      errors.push(`${label} entries must be positive integer chain ids`);
      return undefined;
    }
    if (v === XDC_MAINNET_CHAIN_ID) {
      errors.push(`${label} must not include ${XDC_MAINNET_CHAIN_ID} (XDC mainnet) — testnet only`);
      return undefined;
    }
    if (!ids.includes(v)) ids.push(v);
  }
  return ids;
}

/**
 * Resolve the endpoint's chain id via eth_chainId. Throws when the chain id
 * cannot be determined — the chain guard refuses to run blind.
 */
async function resolveChainId(
  fetchImpl: typeof fetch,
  endpointUrl: string,
  timeoutMs: number
): Promise<number> {
  let data: any;
  try {
    data = await jsonRpc(fetchImpl, endpointUrl, 'eth_chainId', [], timeoutMs);
  } catch (err) {
    throw new Error(`chain guard: cannot determine chain id from ${endpointUrl}: ${sanitizeError(err)}`);
  }
  if (data.error) {
    throw new Error(`chain guard: eth_chainId rejected by ${endpointUrl}: ${sanitizeError(data.error?.message ?? data.error)}`);
  }
  const chainId = typeof data.result === 'string' ? Number.parseInt(data.result, 16) : NaN;
  if (!Number.isInteger(chainId) || chainId < 1) {
    throw new Error(`chain guard: invalid eth_chainId result from ${endpointUrl}: ${String(data.result)}`);
  }
  return chainId;
}

/** The hard mainnet/pin guard, applied to a resolved chain id. Throws on refusal. */
export function assertChainAllowed(chainId: number, allowedChainIds?: number[]): void {
  if (chainId === XDC_MAINNET_CHAIN_ID) {
    throw new Error(`chain guard: refusing to run against XDC mainnet (chainId ${XDC_MAINNET_CHAIN_ID})`);
  }
  if (allowedChainIds && !allowedChainIds.includes(chainId)) {
    throw new Error(
      `chain guard: chainId ${chainId} is not in the scenario's allowedChainIds [${allowedChainIds.join(', ')}]`
    );
  }
}

// ─────────────────────────────────────────────────────────────
// Spam scenarios — `spam-scenario/v1`
// ─────────────────────────────────────────────────────────────

export interface SpamScenario {
  specVersion: typeof SPAM_SPEC_VERSION;
  /** Stable machine id, e.g. 'self-transfer'. Lowercase slug. */
  scenarioId: string;
  /** Monotonically increasing scenario revision (pinned in the repo). */
  version: number;
  description?: string;
  /** Pinned PRNG seed — the send plan is a pure function of (id, version, seed, payloads). */
  seed: string;
  txCount: number;
  targetTps: number;
  concurrency: number;
  timeoutMs: number;
  /** Pre-signed raw transactions (0x-hex), signed offline — never private keys. */
  payloads: string[];
  /** Optional chain-id pin, e.g. [51] for Apothem. May never include 50. */
  allowedChainIds?: number[];
}

export interface SpamScenarioParseResult {
  valid: boolean;
  errors: string[];
  scenario: SpamScenario | null;
}

/** Parse and validate a spam scenario (spec `spam-scenario/v1`). Never throws. */
export function parseSpamScenario(input: unknown): SpamScenarioParseResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { valid: false, errors: ['scenario must be a JSON object'], scenario: null };
  }

  if (input.specVersion !== SPAM_SPEC_VERSION) {
    errors.push(`specVersion must be "${SPAM_SPEC_VERSION}"`);
  }

  const scenarioId = input.scenarioId;
  if (typeof scenarioId !== 'string' || !ID_RE.test(scenarioId)) {
    errors.push('scenarioId must be a lowercase slug (1–64 chars, [a-z0-9-])');
  }

  const version = input.version;
  if (!isInteger(version) || version < 1) {
    errors.push('version must be an integer >= 1');
  }

  const seed = input.seed;
  if (typeof seed !== 'string' || seed.length === 0 || seed.length > 128) {
    errors.push('seed must be a non-empty string (max 128 chars)');
  }

  const txCount = input.txCount;
  if (!isInteger(txCount) || txCount < 1 || txCount > MAX_SPAM_TXS) {
    errors.push(`txCount must be an integer between 1 and ${MAX_SPAM_TXS}`);
  }

  const targetTps = input.targetTps;
  if (typeof targetTps !== 'number' || !Number.isFinite(targetTps) || targetTps <= 0 || targetTps > MAX_TARGET_TPS) {
    errors.push(`targetTps must be a number in (0, ${MAX_TARGET_TPS}]`);
  }

  const concurrency = input.concurrency;
  if (!isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    errors.push(`concurrency must be an integer between 1 and ${MAX_CONCURRENCY}`);
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    errors.push(`timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
  }

  const payloads: string[] = [];
  if (!Array.isArray(input.payloads)) {
    errors.push('payloads must be an array of 0x-hex raw transactions (may be empty and supplied via --payloads)');
  } else if (input.payloads.length > MAX_PAYLOADS) {
    errors.push(`payloads may have at most ${MAX_PAYLOADS} entries`);
  } else {
    input.payloads.forEach((p, i) => {
      if (typeof p !== 'string' || !RAW_TX_RE.test(p)) {
        errors.push(`payloads[${i}] must be a 0x-hex raw transaction`);
      } else {
        payloads.push(p);
      }
    });
  }

  const allowedChainIds = parseAllowedChainIds(input.allowedChainIds, 'allowedChainIds', errors);

  if (errors.length > 0) {
    return { valid: false, errors, scenario: null };
  }

  return {
    valid: true,
    errors: [],
    scenario: {
      specVersion: SPAM_SPEC_VERSION,
      scenarioId: scenarioId as string,
      version: version as number,
      description: typeof input.description === 'string' ? input.description.slice(0, 512) : undefined,
      seed: seed as string,
      txCount: txCount as number,
      targetTps: targetTps as number,
      concurrency: concurrency as number,
      timeoutMs: timeoutMs as number,
      payloads,
      ...(allowedChainIds ? { allowedChainIds } : {}),
    },
  };
}

/** One planned send: the payload chosen for this slot and when it is due. */
export interface SpamPlanEntry {
  seq: number;
  /** Raw transaction chosen for this slot ('' when the scenario has no payloads yet). */
  payload: string;
  /** Milliseconds after run start at which this send is due (target-TPS pacing). */
  dueMs: number;
}

/**
 * Expand a scenario into its deterministic send plan. Payload selection is a
 * pure function of (scenarioId, version, seed, payloads) via the shared
 * seeded PRNG (#462), so runs are reproducible. Sends are evenly spaced at
 * `targetTps`.
 */
export function buildSpamPlan(scenario: SpamScenario): SpamPlanEntry[] {
  const rand = seededRandom(`${scenario.scenarioId}@v${scenario.version}:${scenario.seed}`);
  const plan: SpamPlanEntry[] = [];
  for (let seq = 0; seq < scenario.txCount; seq++) {
    const idx =
      scenario.payloads.length > 0 ? Math.floor(rand() * scenario.payloads.length) % scenario.payloads.length : 0;
    plan.push({
      seq,
      payload: scenario.payloads[idx] ?? '',
      dueMs: Math.round((seq * 1000) / scenario.targetTps),
    });
  }
  return plan;
}

// ─────────────────────────────────────────────────────────────
// Spam run result — `spam-run-result/v1`
// ─────────────────────────────────────────────────────────────

export interface SpamRunResult {
  resultVersion: typeof SPAM_RESULT_VERSION;
  scenarioId: string;
  scenarioVersion: number;
  seed: string;
  /** Chain id the run executed against (never 50 — the chain guard refuses first). */
  chainId: number;
  endpointUrl: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  txCount: number;
  targetTps: number;
  concurrency: number;
  okCount: number;
  errorCount: number;
  errorRatePct: number;
  achievedTps: number;
  /** Accept-latency percentiles over successful sends; null when none succeeded. */
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  latencyP99Ms: number | null;
  /** Top 5 RPC/transport error strings by frequency. */
  topErrors: Array<{ error: string; count: number }>;
}

/**
 * Execute a spam scenario against one endpoint. Calls eth_chainId first and
 * throws (chain-guard refusal) on mainnet, on an unpinned chain, or when the
 * chain id cannot be determined. A bounded worker pool walks the
 * deterministic plan, pacing each send to its due time; per-send
 * transport/RPC failures land in the result, they do not throw.
 */
export async function runSpamScenario(opts: {
  scenario: SpamScenario;
  endpointUrl: string;
  fetchImpl?: typeof fetch;
  nowFn?: () => number;
  dateFn?: () => Date;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<SpamRunResult> {
  const { scenario, endpointUrl } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.nowFn ?? (() => Date.now());
  const dateFn = opts.dateFn ?? (() => new Date());
  const sleep = opts.sleepFn ?? defaultSleep;

  if (scenario.payloads.length === 0) {
    throw new Error('scenario has no payloads — supply pre-signed raw transactions via --payloads');
  }

  // Chain guard: refuse mainnet, unpinned chains, and undeterminable chain ids.
  const chainId = await resolveChainId(fetchImpl, endpointUrl, scenario.timeoutMs);
  assertChainAllowed(chainId, scenario.allowedChainIds);

  const plan = buildSpamPlan(scenario);
  const samples: Array<{ ok: boolean; latencyMs: number; error: string | null }> = new Array(plan.length);

  const startedAt = dateFn();
  const started = now();

  let next = 0;
  async function worker(): Promise<void> {
    while (next < plan.length) {
      const item = plan[next++]!;
      const waitMs = started + item.dueMs - now();
      if (waitMs > 0) await sleep(waitMs);
      const t0 = now();
      let ok = false;
      let error: string | null = null;
      try {
        const data = await jsonRpc(fetchImpl, endpointUrl, 'eth_sendRawTransaction', [item.payload], scenario.timeoutMs);
        if (data.error) {
          error = sanitizeError(
            typeof data.error === 'object' && data.error !== null
              ? String((data.error as any).message ?? 'rpc_error')
              : String(data.error)
          );
        } else if (typeof data.result !== 'string' || !RAW_TX_RE.test(data.result)) {
          error = 'missing_tx_hash';
        } else {
          ok = true;
        }
      } catch (err: any) {
        error = sanitizeError(err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : err);
      }
      samples[item.seq] = { ok, latencyMs: now() - t0, error };
    }
  }

  const workers = Array.from({ length: Math.min(scenario.concurrency, plan.length) }, () => worker());
  await Promise.all(workers);

  const finished = now();
  const finishedAt = dateFn();
  const durationMs = Math.max(0, finished - started);

  const okSamples = samples.filter((s) => s.ok);
  const latencies = okSamples.map((s) => s.latencyMs).sort((a, b) => a - b);
  const errorCounts = new Map<string, number>();
  for (const s of samples) {
    if (s.error) errorCounts.set(s.error, (errorCounts.get(s.error) ?? 0) + 1);
  }
  const topErrors = [...errorCounts.entries()]
    .map(([error, count]) => ({ error, count }))
    .sort((a, b) => b.count - a.count || a.error.localeCompare(b.error))
    .slice(0, MAX_TOP_ERRORS);

  return {
    resultVersion: SPAM_RESULT_VERSION,
    scenarioId: scenario.scenarioId,
    scenarioVersion: scenario.version,
    seed: scenario.seed,
    chainId,
    endpointUrl,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs,
    txCount: scenario.txCount,
    targetTps: scenario.targetTps,
    concurrency: scenario.concurrency,
    okCount: okSamples.length,
    errorCount: samples.length - okSamples.length,
    errorRatePct: samples.length > 0 ? round2(((samples.length - okSamples.length) / samples.length) * 100) : 0,
    achievedTps: durationMs > 0 ? round2(samples.length / (durationMs / 1000)) : 0,
    latencyP50Ms: latencies.length > 0 ? round2(percentile(latencies, 50) ?? 0) : null,
    latencyP95Ms: latencies.length > 0 ? round2(percentile(latencies, 95) ?? 0) : null,
    latencyP99Ms: latencies.length > 0 ? round2(percentile(latencies, 99) ?? 0) : null,
    topErrors,
  };
}

// ─────────────────────────────────────────────────────────────
// Stress campaigns — `stress-campaign/v1`
// ─────────────────────────────────────────────────────────────

/** One timed load phase of a campaign (e.g. ramp-up / hold / spike / cooldown). */
export interface CampaignPhase {
  /** Lowercase slug, unique within the campaign. */
  name: string;
  durationSec: number;
  targetTps: number;
}

export interface CampaignSchedule {
  /** ISO-8601 first occurrence. */
  anchor: string;
  intervalMinutes: number;
}

export interface StressCampaign {
  specVersion: typeof CAMPAIGN_SPEC_VERSION;
  campaignId: string;
  version: number;
  description?: string;
  /** Campaign seed; phase scenarios derive `<seed>:<phaseName>`. */
  seed: string;
  concurrency: number;
  timeoutMs: number;
  phases: CampaignPhase[];
  /** Optional recurring schedule (anchor + interval). */
  schedule?: CampaignSchedule;
  /** When set, the run is scored pass/fail on the overall error rate. */
  maxErrorRatePct?: number;
  allowedChainIds?: number[];
}

export interface CampaignParseResult {
  valid: boolean;
  errors: string[];
  scenario: StressCampaign | null;
}

/** Parse and validate a stress campaign (spec `stress-campaign/v1`). Never throws. */
export function parseStressCampaign(input: unknown): CampaignParseResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { valid: false, errors: ['campaign must be a JSON object'], scenario: null };
  }

  if (input.specVersion !== CAMPAIGN_SPEC_VERSION) {
    errors.push(`specVersion must be "${CAMPAIGN_SPEC_VERSION}"`);
  }

  const campaignId = input.campaignId;
  if (typeof campaignId !== 'string' || !ID_RE.test(campaignId)) {
    errors.push('campaignId must be a lowercase slug (1–64 chars, [a-z0-9-])');
  }

  const version = input.version;
  if (!isInteger(version) || version < 1) {
    errors.push('version must be an integer >= 1');
  }

  const seed = input.seed;
  if (typeof seed !== 'string' || seed.length === 0 || seed.length > 128) {
    errors.push('seed must be a non-empty string (max 128 chars)');
  }

  const concurrency = input.concurrency;
  if (!isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    errors.push(`concurrency must be an integer between 1 and ${MAX_CONCURRENCY}`);
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    errors.push(`timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
  }

  const phases: CampaignPhase[] = [];
  if (!Array.isArray(input.phases) || input.phases.length === 0) {
    errors.push('phases must be a non-empty array');
  } else if (input.phases.length > MAX_PHASES) {
    errors.push(`phases may have at most ${MAX_PHASES} entries`);
  } else {
    const seen = new Set<string>();
    input.phases.forEach((entry, i) => {
      if (!isPlainObject(entry)) {
        errors.push(`phases[${i}] must be an object`);
        return;
      }
      if (typeof entry.name !== 'string' || !ID_RE.test(entry.name)) {
        errors.push(`phases[${i}].name must be a lowercase slug (1–64 chars, [a-z0-9-])`);
        return;
      }
      if (seen.has(entry.name)) {
        errors.push(`phases[${i}].name "${entry.name}" is duplicated`);
        return;
      }
      if (!isInteger(entry.durationSec) || entry.durationSec < 1 || entry.durationSec > MAX_PHASE_DURATION_SEC) {
        errors.push(`phases[${i}].durationSec must be an integer between 1 and ${MAX_PHASE_DURATION_SEC}`);
        return;
      }
      if (
        typeof entry.targetTps !== 'number' ||
        !Number.isFinite(entry.targetTps) ||
        entry.targetTps <= 0 ||
        entry.targetTps > MAX_TARGET_TPS
      ) {
        errors.push(`phases[${i}].targetTps must be a number in (0, ${MAX_TARGET_TPS}]`);
        return;
      }
      seen.add(entry.name);
      phases.push({ name: entry.name, durationSec: entry.durationSec, targetTps: entry.targetTps });
    });
  }

  let schedule: CampaignSchedule | undefined;
  if (input.schedule !== undefined) {
    if (!isPlainObject(input.schedule)) {
      errors.push('schedule must be an object of { anchor, intervalMinutes }');
    } else {
      const anchorMs = typeof input.schedule.anchor === 'string' ? Date.parse(input.schedule.anchor) : NaN;
      if (!Number.isFinite(anchorMs)) {
        errors.push('schedule.anchor must be an ISO-8601 timestamp');
      }
      const interval = input.schedule.intervalMinutes;
      if (!isInteger(interval) || interval < 1) {
        errors.push('schedule.intervalMinutes must be an integer >= 1');
      }
      if (Number.isFinite(anchorMs) && isInteger(interval) && interval >= 1) {
        schedule = { anchor: new Date(anchorMs).toISOString(), intervalMinutes: interval };
      }
    }
  }

  let maxErrorRatePct: number | undefined;
  if (input.maxErrorRatePct !== undefined) {
    const v = input.maxErrorRatePct;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) {
      errors.push('maxErrorRatePct must be a number between 0 and 100');
    } else {
      maxErrorRatePct = v;
    }
  }

  const allowedChainIds = parseAllowedChainIds(input.allowedChainIds, 'allowedChainIds', errors);

  if (errors.length > 0) {
    return { valid: false, errors, scenario: null };
  }

  return {
    valid: true,
    errors: [],
    scenario: {
      specVersion: CAMPAIGN_SPEC_VERSION,
      campaignId: campaignId as string,
      version: version as number,
      description: typeof input.description === 'string' ? input.description.slice(0, 512) : undefined,
      seed: seed as string,
      concurrency: concurrency as number,
      timeoutMs: timeoutMs as number,
      phases,
      ...(schedule ? { schedule } : {}),
      ...(maxErrorRatePct !== undefined ? { maxErrorRatePct } : {}),
      ...(allowedChainIds ? { allowedChainIds } : {}),
    },
  };
}

/** Total campaign duration in seconds (sum of phase durations). */
export function campaignDurationSec(campaign: StressCampaign): number {
  return campaign.phases.reduce((a, p) => a + p.durationSec, 0);
}

/**
 * Next scheduled campaign start at or after `atMs`, in epoch milliseconds.
 * Returns null for campaigns without a schedule.
 */
export function nextCampaignStart(campaign: StressCampaign, atMs: number): number | null {
  const schedule = campaign.schedule;
  if (!schedule) return null;
  const anchorMs = Date.parse(schedule.anchor);
  const intervalMs = schedule.intervalMinutes * 60_000;
  if (atMs <= anchorMs) return anchorMs;
  const k = Math.ceil((atMs - anchorMs) / intervalMs);
  return anchorMs + k * intervalMs;
}

/**
 * All scheduled campaign starts in [fromMs, toMs), in epoch milliseconds,
 * ascending. Empty for campaigns without a schedule.
 */
export function campaignStartsBetween(campaign: StressCampaign, fromMs: number, toMs: number): number[] {
  const starts: number[] = [];
  if (toMs <= fromMs) return starts;
  let next = nextCampaignStart(campaign, fromMs);
  const intervalMs = campaign.schedule ? campaign.schedule.intervalMinutes * 60_000 : 0;
  while (next !== null && next < toMs) {
    starts.push(next);
    next += intervalMs;
  }
  return starts;
}

/** Expand one campaign phase into its standalone spam scenario. */
export function phaseToSpamScenario(
  campaign: StressCampaign,
  phase: CampaignPhase,
  payloads: string[]
): SpamScenario {
  return {
    specVersion: SPAM_SPEC_VERSION,
    scenarioId: `${campaign.campaignId}-${phase.name}`,
    version: campaign.version,
    seed: `${campaign.seed}:${phase.name}`,
    txCount: Math.max(1, Math.round(phase.targetTps * phase.durationSec)),
    targetTps: phase.targetTps,
    concurrency: campaign.concurrency,
    timeoutMs: campaign.timeoutMs,
    payloads,
    ...(campaign.allowedChainIds ? { allowedChainIds: campaign.allowedChainIds } : {}),
  };
}

export type CampaignVerdict = 'pass' | 'fail' | 'unscored';

export interface CampaignPhaseResult {
  name: string;
  durationSec: number;
  targetTps: number;
  result: SpamRunResult;
}

export interface StressCampaignResult {
  resultVersion: typeof CAMPAIGN_RESULT_VERSION;
  campaignId: string;
  campaignVersion: number;
  seed: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  verdict: CampaignVerdict;
  /** Only set when the campaign pins maxErrorRatePct. */
  maxErrorRatePct: number | null;
  overall: {
    txCount: number;
    okCount: number;
    errorCount: number;
    errorRatePct: number;
    achievedTps: number;
  };
  phases: CampaignPhaseResult[];
}

/**
 * Execute a campaign by driving each phase through the caller-supplied
 * spammer (`runPhase`). Phases run sequentially; each becomes its own spam
 * scenario (seed `<campaignSeed>:<phaseName>`), so phases are independently
 * reproducible. The verdict is scored against maxErrorRatePct when the
 * campaign pins one, otherwise it is 'unscored'.
 */
export async function runStressCampaign(opts: {
  campaign: StressCampaign;
  payloads: string[];
  runPhase: (scenario: SpamScenario, phase: CampaignPhase) => Promise<SpamRunResult>;
  nowFn?: () => number;
  dateFn?: () => Date;
}): Promise<StressCampaignResult> {
  const { campaign, payloads, runPhase } = opts;
  const now = opts.nowFn ?? (() => Date.now());
  const dateFn = opts.dateFn ?? (() => new Date());

  const startedAt = dateFn();
  const started = now();

  const phases: CampaignPhaseResult[] = [];
  for (const phase of campaign.phases) {
    const scenario = phaseToSpamScenario(campaign, phase, payloads);
    const result = await runPhase(scenario, phase);
    phases.push({ name: phase.name, durationSec: phase.durationSec, targetTps: phase.targetTps, result });
  }

  const finished = now();
  const finishedAt = dateFn();
  const durationMs = Math.max(0, finished - started);

  const txCount = phases.reduce((a, p) => a + p.result.txCount, 0);
  const okCount = phases.reduce((a, p) => a + p.result.okCount, 0);
  const errorCount = txCount - okCount;
  const errorRatePct = txCount > 0 ? round2((errorCount / txCount) * 100) : 0;

  const verdict: CampaignVerdict =
    campaign.maxErrorRatePct === undefined ? 'unscored' : errorRatePct <= campaign.maxErrorRatePct ? 'pass' : 'fail';

  return {
    resultVersion: CAMPAIGN_RESULT_VERSION,
    campaignId: campaign.campaignId,
    campaignVersion: campaign.version,
    seed: campaign.seed,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs,
    verdict,
    maxErrorRatePct: campaign.maxErrorRatePct ?? null,
    overall: {
      txCount,
      okCount,
      errorCount,
      errorRatePct,
      achievedTps: durationMs > 0 ? round2(txCount / (durationMs / 1000)) : 0,
    },
    phases,
  };
}

// ─────────────────────────────────────────────────────────────
// Chaos drills — `chaos-drill/v1`
// ─────────────────────────────────────────────────────────────

export interface DrillEndpoint {
  /** Lowercase slug, unique within the drill. */
  name: string;
  url: string;
}

export const DRILL_STEP_ACTIONS = [
  'probe',
  'expectHealthy',
  'fault',
  'heal',
  'expectOutage',
  'expectRecovery',
  'wait',
] as const;
export type DrillStepAction = (typeof DRILL_STEP_ACTIONS)[number];

export interface DrillStep {
  action: DrillStepAction;
  /** Endpoint name — required for every action except 'wait'. */
  target?: string;
  /** Deadline for expectOutage / expectRecovery. */
  withinSec?: number;
  /** Pause length for 'wait'. */
  durationSec?: number;
}

export interface ChaosDrill {
  specVersion: typeof DRILL_SPEC_VERSION;
  drillId: string;
  version: number;
  description?: string;
  endpoints: DrillEndpoint[];
  steps: DrillStep[];
}

export interface DrillParseResult {
  valid: boolean;
  errors: string[];
  scenario: ChaosDrill | null;
}

/** Parse and validate a chaos drill (spec `chaos-drill/v1`). Never throws. */
export function parseChaosDrill(input: unknown): DrillParseResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { valid: false, errors: ['drill must be a JSON object'], scenario: null };
  }

  if (input.specVersion !== DRILL_SPEC_VERSION) {
    errors.push(`specVersion must be "${DRILL_SPEC_VERSION}"`);
  }

  const drillId = input.drillId;
  if (typeof drillId !== 'string' || !ID_RE.test(drillId)) {
    errors.push('drillId must be a lowercase slug (1–64 chars, [a-z0-9-])');
  }

  const version = input.version;
  if (!isInteger(version) || version < 1) {
    errors.push('version must be an integer >= 1');
  }

  const endpoints: DrillEndpoint[] = [];
  if (!Array.isArray(input.endpoints) || input.endpoints.length === 0) {
    errors.push('endpoints must be a non-empty array of { name, url }');
  } else if (input.endpoints.length > MAX_DRILL_ENDPOINTS) {
    errors.push(`endpoints may have at most ${MAX_DRILL_ENDPOINTS} entries`);
  } else {
    const seen = new Set<string>();
    input.endpoints.forEach((entry, i) => {
      if (!isPlainObject(entry)) {
        errors.push(`endpoints[${i}] must be an object of { name, url }`);
        return;
      }
      if (typeof entry.name !== 'string' || !ID_RE.test(entry.name)) {
        errors.push(`endpoints[${i}].name must be a lowercase slug (1–64 chars, [a-z0-9-])`);
        return;
      }
      if (!isValidHttpUrl(entry.url)) {
        errors.push(`endpoints[${i}].url must be a valid http(s) URL`);
        return;
      }
      if (seen.has(entry.name)) {
        errors.push(`endpoints[${i}].name "${entry.name}" is duplicated`);
        return;
      }
      seen.add(entry.name);
      endpoints.push({ name: entry.name, url: entry.url });
    });
  }

  const steps: DrillStep[] = [];
  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    errors.push('steps must be a non-empty array');
  } else if (input.steps.length > MAX_DRILL_STEPS) {
    errors.push(`steps may have at most ${MAX_DRILL_STEPS} entries`);
  } else {
    const endpointNames = new Set(endpoints.map((e) => e.name));
    input.steps.forEach((entry, i) => {
      if (!isPlainObject(entry)) {
        errors.push(`steps[${i}] must be an object`);
        return;
      }
      const action = entry.action;
      if (typeof action !== 'string' || !(DRILL_STEP_ACTIONS as readonly string[]).includes(action)) {
        errors.push(`steps[${i}].action must be one of ${DRILL_STEP_ACTIONS.join(', ')}`);
        return;
      }
      const step: DrillStep = { action: action as DrillStepAction };
      if (action === 'wait') {
        if (!isInteger(entry.durationSec) || entry.durationSec < 1 || entry.durationSec > MAX_STEP_WAIT_SEC) {
          errors.push(`steps[${i}].durationSec must be an integer between 1 and ${MAX_STEP_WAIT_SEC}`);
          return;
        }
        step.durationSec = entry.durationSec;
      } else {
        if (typeof entry.target !== 'string' || !endpointNames.has(entry.target)) {
          errors.push(`steps[${i}].target must name a declared endpoint`);
          return;
        }
        step.target = entry.target;
        if (action === 'expectOutage' || action === 'expectRecovery') {
          if (!isInteger(entry.withinSec) || entry.withinSec < 1 || entry.withinSec > MAX_STEP_WAIT_SEC) {
            errors.push(`steps[${i}].withinSec must be an integer between 1 and ${MAX_STEP_WAIT_SEC}`);
            return;
          }
          step.withinSec = entry.withinSec;
        }
      }
      steps.push(step);
    });
  }

  if (errors.length > 0) {
    return { valid: false, errors, scenario: null };
  }

  return {
    valid: true,
    errors: [],
    scenario: {
      specVersion: DRILL_SPEC_VERSION,
      drillId: drillId as string,
      version: version as number,
      description: typeof input.description === 'string' ? input.description.slice(0, 512) : undefined,
      endpoints,
      steps,
    },
  };
}

// ─────────────────────────────────────────────────────────────
// Chaos-drill runner — `chaos-drill-result/v1`
// ─────────────────────────────────────────────────────────────

/** Fault-injection backend (simulator, toxiproxy-style HTTP adapter, …). */
export interface FaultController {
  applyFault(target: string): Promise<void>;
  clearFault(target: string): Promise<void>;
}

export interface DrillStepEvidence {
  index: number;
  action: DrillStepAction;
  target: string | null;
  ok: boolean;
  detail: string;
  startedAt: string;
  durationMs: number;
}

export interface ChaosDrillResult {
  resultVersion: typeof DRILL_RESULT_VERSION;
  drillId: string;
  drillVersion: number;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  verdict: 'pass' | 'fail';
  steps: DrillStepEvidence[];
  /** Faults that could not be healed on exit — reported, never rewriting the verdict. */
  cleanupErrors: string[];
}

const PROBE_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 500;

/**
 * Execute a chaos drill step by step, collecting per-step evidence. Every
 * planned step runs (a failed step marks the verdict 'fail' but does not
 * abort the drill). Outstanding faults are always healed on exit; cleanup
 * failures land in cleanupErrors and do not rewrite the planned-step verdict.
 */
export async function runChaosDrill(opts: {
  drill: ChaosDrill;
  faultController: FaultController;
  fetchImpl?: typeof fetch;
  nowFn?: () => number;
  dateFn?: () => Date;
  sleepFn?: (ms: number) => Promise<void>;
  probeTimeoutMs?: number;
  pollIntervalMs?: number;
}): Promise<ChaosDrillResult> {
  const { drill, faultController } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.nowFn ?? (() => Date.now());
  const dateFn = opts.dateFn ?? (() => new Date());
  const sleep = opts.sleepFn ?? defaultSleep;
  const probeTimeoutMs = opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? POLL_INTERVAL_MS;

  const urlFor = (target: string): string => {
    const ep = drill.endpoints.find((e) => e.name === target);
    if (!ep) throw new Error(`unknown endpoint "${target}"`);
    return ep.url;
  };

  /** true when the endpoint answers eth_blockNumber with a valid hex value. */
  async function isHealthy(target: string): Promise<boolean> {
    try {
      const data = await jsonRpc(fetchImpl, urlFor(target), 'eth_blockNumber', [], probeTimeoutMs);
      return !data.error && typeof data.result === 'string' && /^0x[0-9a-fA-F]+$/.test(data.result);
    } catch {
      return false;
    }
  }

  /** Poll until healthy/unhealthy flips or the deadline passes; returns the observed state. */
  async function waitForState(target: string, healthy: boolean, withinSec: number): Promise<boolean> {
    const deadline = now() + withinSec * 1000;
    for (;;) {
      const state = await isHealthy(target);
      if (state === healthy) return true;
      if (now() >= deadline) return false;
      await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - now())));
    }
  }

  const startedAt = dateFn();
  const started = now();
  const evidence: DrillStepEvidence[] = [];
  const outstandingFaults = new Set<string>();
  const cleanupErrors: string[] = [];

  try {
    for (let index = 0; index < drill.steps.length; index++) {
      const step = drill.steps[index]!;
      const stepStartedAt = dateFn();
      const t0 = now();
      let ok = false;
      let detail = '';
      try {
        switch (step.action) {
          case 'probe':
          case 'expectHealthy': {
            ok = await isHealthy(step.target!);
            detail = ok ? 'endpoint answered eth_blockNumber' : 'endpoint did not answer eth_blockNumber';
            break;
          }
          case 'fault': {
            await faultController.applyFault(step.target!);
            outstandingFaults.add(step.target!);
            ok = true;
            detail = 'fault applied';
            break;
          }
          case 'heal': {
            await faultController.clearFault(step.target!);
            outstandingFaults.delete(step.target!);
            ok = true;
            detail = 'fault cleared';
            break;
          }
          case 'expectOutage': {
            ok = await waitForState(step.target!, false, step.withinSec!);
            detail = ok
              ? `outage observed within ${step.withinSec}s`
              : `endpoint still healthy after ${step.withinSec}s`;
            break;
          }
          case 'expectRecovery': {
            ok = await waitForState(step.target!, true, step.withinSec!);
            detail = ok
              ? `recovery observed within ${step.withinSec}s`
              : `endpoint still down after ${step.withinSec}s`;
            break;
          }
          case 'wait': {
            await sleep(step.durationSec! * 1000);
            ok = true;
            detail = `waited ${step.durationSec}s`;
            break;
          }
        }
      } catch (err) {
        ok = false;
        detail = sanitizeError(err);
      }
      evidence.push({
        index,
        action: step.action,
        target: step.target ?? null,
        ok,
        detail,
        startedAt: stepStartedAt.toISOString(),
        durationMs: Math.max(0, now() - t0),
      });
    }
  } finally {
    // Outstanding faults are always healed on exit, even after a thrown step.
    for (const target of outstandingFaults) {
      try {
        await faultController.clearFault(target);
        outstandingFaults.delete(target);
      } catch (err) {
        cleanupErrors.push(`heal ${target}: ${sanitizeError(err)}`);
      }
    }
  }

  const finishedAt = dateFn();
  const verdict = evidence.every((s) => s.ok) ? 'pass' : 'fail';

  return {
    resultVersion: DRILL_RESULT_VERSION,
    drillId: drill.drillId,
    drillVersion: drill.version,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: Math.max(0, now() - started),
    verdict,
    steps: evidence,
    cleanupErrors,
  };
}
