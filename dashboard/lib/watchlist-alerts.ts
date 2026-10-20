/**
 * Per-masternode-address watchlist alerts (#1159).
 *
 * A watched address needs no registered node. Events come from the same
 * measured inputs the consensus alert rules use (#1191): penalty events and
 * sealing stats via `ConsensusInputs`, plus resignations (masternode_lifecycle)
 * and reward shortfalls (reward_shortfalls). Each event is matched to every
 * operator watching the address with that toggle on, then sent as a one-shot
 * alert through the normal delivery path (alert channels are global).
 *
 * An unmeasured input skips only its own event type; it never reads as "no
 * events" for the operator and never errors the others.
 */

import { query } from './db';
import { logger } from './logger';
import {
  analyzeMissedSeals,
  defaultConsensusInputs,
  type ConsensusInputs,
} from './consensus-alert-inputs';
import {
  allWatchEntries,
  recentResignations,
  recentRewardShortfalls,
  type WatchlistRow,
} from './db/queries/watchlist';
import type { OneShotAlertInput } from './alert-engine';

export type WatchEventKind = 'penalty' | 'resign' | 'reward_shortfall' | 'missed_seal';

export interface WatchEvent {
  kind: WatchEventKind;
  /** Lower-case 0x address. */
  address: string;
  /** Stable per-occurrence key (epoch or timestamp), part of the dedupe fingerprint. */
  key: string;
  message: string;
}

const TOGGLE: Record<WatchEventKind, keyof Pick<WatchlistRow, 'on_penalty' | 'on_resign' | 'on_reward_shortfall' | 'on_missed_seal'>> = {
  penalty: 'on_penalty',
  resign: 'on_resign',
  reward_shortfall: 'on_reward_shortfall',
  missed_seal: 'on_missed_seal',
};

const TITLE: Record<WatchEventKind, string> = {
  penalty: 'Watched masternode penalized',
  resign: 'Watched masternode resigned',
  reward_shortfall: 'Watched masternode reward shortfall',
  missed_seal: 'Watched masternode missing seals',
};

/**
 * Fan events out to the operators watching each address, honouring toggles.
 * Pure: one alert per (operator, event). Events for unwatched addresses drop.
 */
export function matchWatchEvents(entries: WatchlistRow[], events: WatchEvent[]): OneShotAlertInput[] {
  const byAddress = new Map<string, WatchlistRow[]>();
  for (const e of entries) {
    const list = byAddress.get(e.address.toLowerCase()) ?? [];
    list.push(e);
    byAddress.set(e.address.toLowerCase(), list);
  }

  const out: OneShotAlertInput[] = [];
  for (const ev of events) {
    for (const w of byAddress.get(ev.address) ?? []) {
      if (!w[TOGGLE[ev.kind]]) continue;
      const who = w.operator_slug ?? `operator ${w.operator_id}`;
      out.push({
        conditionType: 'watchlist_event',
        name: TITLE[ev.kind],
        severity: 'warning',
        fingerprintKey: `${w.operator_id}:${ev.address}:${ev.kind}:${ev.key}`,
        nodeName: `${ev.address.slice(0, 8)}…${ev.address.slice(-4)} (${who})`,
        message: `${ev.message} Watched by ${who}.`,
      });
    }
  }
  return out;
}

export interface WatchEventSources {
  inputs: Pick<ConsensusInputs, 'penaltyEvents' | 'sealingRows'>;
  resignations(addresses: string[], sinceMinutes: number): Promise<Array<{ address: string; resigned_at: string }>>;
  shortfalls(addresses: string[], sinceMinutes: number): Promise<Array<{ address: string; epoch: number; shortfall_pct: string }>>;
}

export interface CollectOptions {
  lookbackMinutes: number;
  /** Consecutive missed-seal epochs that count as an event. */
  missedSealStreak: number;
  sealWindowEpochs: number;
}

/** Collect events for the watched addresses; `skipped` names unmeasured sources. */
export async function collectWatchEvents(
  entries: WatchlistRow[],
  src: WatchEventSources,
  opts: CollectOptions
): Promise<{ events: WatchEvent[]; skipped: string[] }> {
  const watched = new Set(entries.map((e) => e.address.toLowerCase()));
  const addresses = [...watched];
  const events: WatchEvent[] = [];
  const skipped: string[] = [];
  if (addresses.length === 0) return { events, skipped };

  if (entries.some((e) => e.on_penalty)) {
    const pen = await src.inputs.penaltyEvents(opts.lookbackMinutes);
    if (!pen.measured) skipped.push(`penalty: ${pen.reason}`);
    else {
      for (const r of pen.value) {
        if (!watched.has(r.address)) continue;
        events.push({
          kind: 'penalty',
          address: r.address,
          key: String(r.epoch),
          message: `Masternode ${r.address} was penalized in epoch ${r.epoch} (detected ${r.detectedAt}).`,
        });
      }
    }
  }

  if (entries.some((e) => e.on_resign)) {
    try {
      for (const r of await src.resignations(addresses, opts.lookbackMinutes)) {
        const at = new Date(r.resigned_at);
        events.push({
          kind: 'resign',
          address: r.address,
          key: String(at.getTime()),
          message: `Masternode ${r.address} resigned at ${at.toISOString()}.`,
        });
      }
    } catch (err: any) {
      skipped.push(`resign: ${err?.message ?? 'unavailable'}`);
    }
  }

  if (entries.some((e) => e.on_reward_shortfall)) {
    try {
      for (const r of await src.shortfalls(addresses, opts.lookbackMinutes)) {
        events.push({
          kind: 'reward_shortfall',
          address: r.address,
          key: String(r.epoch),
          message: `Masternode ${r.address} received ${Number(r.shortfall_pct)}% less than expected in epoch ${r.epoch}.`,
        });
      }
    } catch (err: any) {
      skipped.push(`reward_shortfall: ${err?.message ?? 'unavailable'}`);
    }
  }

  if (entries.some((e) => e.on_missed_seal)) {
    const rows = await src.inputs.sealingRows(opts.sealWindowEpochs);
    if (!rows.measured) skipped.push(`missed_seal: ${rows.reason}`);
    else if (rows.value.length === 0) skipped.push('missed_seal: no sealing rows computed yet');
    else {
      // Classify on the whole set (network-wide epochs are excluded), then
      // report only the watched addresses.
      const { summaries, networkWideEpochs } = analyzeMissedSeals(rows.value);
      for (const address of watched) {
        const s = summaries.get(address);
        if (!s || s.streak < opts.missedSealStreak) continue;
        const latest = Math.max(...rows.value.filter((r) => r.address === address).map((r) => r.epoch));
        events.push({
          kind: 'missed_seal',
          address,
          key: String(latest),
          message:
            `Masternode ${address} missed seals in ${s.streak} consecutive epochs ` +
            `(latest epoch ${latest}; ${networkWideEpochs.size} network-wide epochs skipped).`,
        });
      }
    }
  }

  return { events, skipped };
}

export interface WatchlistRunResult {
  watched: number;
  events: number;
  sent: number;
  skipped: string[];
}

export async function runWatchlistAlerts(deps: {
  entries(): Promise<WatchlistRow[]>;
  sources: WatchEventSources;
  fire(input: OneShotAlertInput): Promise<number | null>;
  options: CollectOptions;
}): Promise<WatchlistRunResult> {
  const entries = await deps.entries();
  const { events, skipped } = await collectWatchEvents(entries, deps.sources, deps.options);
  let sent = 0;
  for (const alert of matchWatchEvents(entries, events)) {
    try {
      if ((await deps.fire(alert)) != null) sent++;
    } catch (err: any) {
      logger.warn('[WatchlistAlerts] alert failed', { message: err?.message, key: alert.fingerprintKey });
    }
  }
  return { watched: entries.length, events: events.length, sent, skipped };
}

/** Production wiring. */
export async function runWatchlistAlertsDefault(): Promise<WatchlistRunResult> {
  const { fireOneShotAlert } = await import('./alert-engine');
  const exec = (sql: string, params?: any[]) => query(sql, params);
  const int = (v: string | undefined, d: number) => {
    const n = Number.parseInt(v ?? '', 10);
    return Number.isFinite(n) && n > 0 ? n : d;
  };
  return runWatchlistAlerts({
    entries: async () => (await allWatchEntries(exec)).rows,
    sources: {
      inputs: defaultConsensusInputs,
      resignations: async (a, m) => (await recentResignations(exec, a, m)).rows,
      shortfalls: async (a, m) => (await recentRewardShortfalls(exec, a, m)).rows,
    },
    fire: fireOneShotAlert,
    options: {
      lookbackMinutes: int(process.env.WATCHLIST_LOOKBACK_MINUTES, 180),
      missedSealStreak: int(process.env.WATCHLIST_MISSED_SEAL_STREAK, 2),
      sealWindowEpochs: 10,
    },
  });
}
