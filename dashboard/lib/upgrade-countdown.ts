/**
 * Hard-fork activation countdown alerts (#1158).
 *
 * Every tick, for each configured chain: read the chain head, compute the ETA
 * of each scheduled upgrade (lib/network-upgrades.ts) and alert once per
 * configured offset (default T-24h and T-1h). Each (chain, upgrade, offset) is
 * claimed in skynet.upgrade_alert_sent before the alert is sent, so a restart
 * or a second worker never repeats it; a failed delivery releases the claim and
 * the next tick retries. A job that starts late (ETA already inside T-1h) sends
 * only the tightest offset and silently marks the wider ones as sent.
 *
 * The head comes from the measured/unmeasured contract: an unreachable RPC
 * means no countdown for that chain this tick, never a guessed ETA.
 */

import { query } from './db';
import { logger } from './logger';
import { defaultConsensusInputs, consensusAlertChainId } from './consensus-alert-inputs';
import {
  DEFAULT_AVG_BLOCK_TIME_SECONDS,
  NETWORK_UPGRADES,
  computeUpgradeEta,
} from './network-upgrades';
import { compareVersions } from './client-adoption';
import { parseClient } from './clients';
import { formatDurationHuman } from './chain-tip-age';
import { claimUpgradeAlert, liveNodeVersions, releaseUpgradeAlert } from './db/queries/upgrade-alerts';
import type { OneShotAlertInput } from './alert-engine';

export const DEFAULT_UPGRADE_OFFSETS_H = [24, 1];

/** `UPGRADE_ALERT_OFFSETS_H` ("24,1") -> unique positive hours, widest first. */
export function parseUpgradeOffsets(raw: string | undefined): number[] {
  const parsed = (raw ?? '')
    .split(',')
    .map((s) => Number.parseFloat(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  const list = [...new Set(parsed)].sort((a, b) => b - a);
  return list.length > 0 ? list : DEFAULT_UPGRADE_OFFSETS_H;
}

/** `UPGRADE_MIN_CLIENT_VERSIONS` ("xdc=2.9.0,erigon=3.0.0") -> client key -> minimum version. */
export function parseMinClientVersions(raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (raw ?? '').split(',')) {
    const [key, version] = part.split('=').map((s) => s.trim());
    if (key && version) out.set(key.toLowerCase(), version);
  }
  return out;
}

export interface CountdownPlan {
  /** Offset to alert on now (the tightest one reached), or null. */
  alertOffset: number | null;
  /** Wider offsets already passed: mark as sent without alerting. */
  silentOffsets: number[];
}

/** Offsets whose window the ETA has entered, split into alert vs silent. */
export function planCountdown(etaSeconds: number, offsetsHours: number[]): CountdownPlan {
  const reached = offsetsHours.filter((h) => etaSeconds <= h * 3600).sort((a, b) => a - b);
  if (reached.length === 0) return { alertOffset: null, silentOffsets: [] };
  return { alertOffset: reached[0]!, silentOffsets: reached.slice(1) };
}

export interface OutdatedNode {
  name: string;
  clientKey: string;
  version: string;
  required: string;
}

/** Nodes whose parsed version is below the required build for their client. Unparseable = not listed. */
export function findOutdatedNodes(
  nodes: Array<{ name: string; clientType: string | null; clientVersion: string | null }>,
  required: Map<string, string>
): OutdatedNode[] {
  const out: OutdatedNode[] = [];
  for (const n of nodes) {
    const parsed = parseClient(n.clientVersion, n.clientType);
    const min = required.get(parsed.key);
    if (!min || !parsed.version) continue;
    const cmp = compareVersions(parsed.version, min);
    if (cmp != null && cmp < 0) {
      out.push({ name: n.name, clientKey: parsed.key, version: parsed.version, required: min });
    }
  }
  return out;
}

export interface CountdownDeps {
  chainIds: number[];
  offsetsHours: number[];
  avgBlockTimeSeconds: number;
  required: Map<string, string>;
  head(chainId: number): Promise<{ measured: true; value: { number: number } } | { measured: false; reason: string }>;
  claim(chainId: number, upgradeId: string, offsetHours: number): Promise<boolean>;
  release(chainId: number, upgradeId: string, offsetHours: number): Promise<void>;
  nodes(chainId: number): Promise<Array<{ name: string; clientType: string | null; clientVersion: string | null }>>;
  fire(input: OneShotAlertInput): Promise<number | null>;
}

export interface CountdownResult {
  sent: string[];
  skipped: string[];
}

export async function runUpgradeCountdown(deps: CountdownDeps): Promise<CountdownResult> {
  const result: CountdownResult = { sent: [], skipped: [] };

  for (const chainId of deps.chainIds) {
    const schedule = NETWORK_UPGRADES.find((n) => n.chainId === chainId);
    if (!schedule) continue;

    const head = await deps.head(chainId);
    if (!head.measured) {
      result.skipped.push(`chain ${chainId}: head unmeasured (${head.reason})`);
      continue;
    }

    // One alert per distinct activation block (forks sharing a block are one event).
    const byBlock = new Map<number, string[]>();
    for (const u of schedule.upgrades) {
      if (u.block == null) continue;
      byBlock.set(u.block, [...(byBlock.get(u.block) ?? []), u.name]);
    }

    for (const [block, names] of byBlock) {
      const eta = computeUpgradeEta(head.value.number, deps.avgBlockTimeSeconds, block);
      if (!eta) continue; // already active
      const plan = planCountdown(eta.etaSeconds, deps.offsetsHours);
      if (plan.alertOffset == null) continue;

      const upgradeId = `${block}:${names.join(' + ')}`.slice(0, 200);
      for (const h of plan.silentOffsets) await deps.claim(chainId, upgradeId, h);
      if (!(await deps.claim(chainId, upgradeId, plan.alertOffset))) continue; // already sent

      const label = names.join(' / ');
      const eta_h = formatDurationHuman(eta.etaSeconds * 1000);
      const outdated = findOutdatedNodes(await deps.nodes(chainId).catch(() => []), deps.required);
      try {
        const id = await deps.fire({
          conditionType: 'upgrade_countdown',
          name: `Hard fork in ${plan.alertOffset}h`,
          severity: plan.alertOffset <= 1 ? 'critical' : 'warning',
          fingerprintKey: `${chainId}:${upgradeId}:${plan.alertOffset}`,
          nodeName: `${schedule.label}: ${label}`,
          message:
            `${label} activates at block ${block} on ${schedule.label} in about ${eta_h} ` +
            `(${eta.blocksRemaining} blocks at ${deps.avgBlockTimeSeconds}s, head ${head.value.number}). ` +
            `Threshold T-${plan.alertOffset}h.` +
            (outdated.length > 0 ? ` ${outdated.length} node(s) run a client below the required build.` : ''),
          value: eta.etaSeconds,
        });
        if (id == null) {
          // silenced or deduped by the alert engine: keep the claim, do not retry
          result.skipped.push(`${upgradeId} T-${plan.alertOffset}h: suppressed`);
          continue;
        }
        result.sent.push(`${chainId}:${upgradeId}:T-${plan.alertOffset}h`);

        if (outdated.length > 0) {
          const shown = outdated.slice(0, 10).map((o) => `${o.name} (${o.version} < ${o.required})`);
          await deps.fire({
            conditionType: 'upgrade_countdown',
            name: 'Nodes below required build',
            severity: plan.alertOffset <= 1 ? 'critical' : 'warning',
            fingerprintKey: `outdated:${chainId}:${upgradeId}:${plan.alertOffset}`,
            nodeName: `${schedule.label}: ${outdated.length} outdated node(s)`,
            message:
              `${outdated.length} node(s) run a client below the build required for ${label} ` +
              `(block ${block}, in about ${eta_h}): ${shown.join(', ')}` +
              (outdated.length > shown.length ? `, +${outdated.length - shown.length} more` : ''),
            value: outdated.length,
          });
        }
      } catch (err: any) {
        await deps.release(chainId, upgradeId, plan.alertOffset);
        logger.warn('[UpgradeCountdown] delivery failed, will retry next tick', {
          upgradeId,
          message: err?.message,
        });
      }
    }
  }
  return result;
}

/** Production wiring: real DB, real RPC, real alert engine. */
export async function runUpgradeCountdownDefault(): Promise<CountdownResult> {
  const { fireOneShotAlert } = await import('./alert-engine');
  const chainIds = (process.env.UPGRADE_ALERT_CHAIN_IDS || String(consensusAlertChainId()))
    .split(',')
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n) && n >= 0);
  const avg = Number.parseFloat(process.env.UPGRADE_AVG_BLOCK_TIME_SECONDS || '');
  return runUpgradeCountdown({
    chainIds,
    offsetsHours: parseUpgradeOffsets(process.env.UPGRADE_ALERT_OFFSETS_H),
    avgBlockTimeSeconds: Number.isFinite(avg) && avg > 0 ? avg : DEFAULT_AVG_BLOCK_TIME_SECONDS,
    required: parseMinClientVersions(process.env.UPGRADE_MIN_CLIENT_VERSIONS),
    head: (id) => defaultConsensusInputs.chainHead(id),
    claim: (id, up, h) => claimUpgradeAlert((sql, p) => query(sql, p), id, up, h),
    release: async (id, up, h) => {
      await releaseUpgradeAlert((sql, p) => query(sql, p), id, up, h);
    },
    nodes: async (id) => {
      const res = await liveNodeVersions((sql, p) => query(sql, p), id);
      return res.rows.map((r) => ({ name: r.name, clientType: r.client_type, clientVersion: r.client_version }));
    },
    fire: fireOneShotAlert,
  });
}
