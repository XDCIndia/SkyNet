/**
 * #1159 watchlist: toggle filtering, per-operator fan-out, address filtering,
 * unmeasured inputs. All sources are stubs.
 */

import { describe, it, expect, vi } from 'vitest';
import { measuredValue, unmeasured } from '@/lib/measured-contract';
import { collectWatchEvents, matchWatchEvents, runWatchlistAlerts, type WatchEventSources } from '@/lib/watchlist-alerts';
import type { WatchlistRow } from '@/lib/db/queries/watchlist';

const A = '0x' + 'a'.repeat(40);
const B = '0x' + 'b'.repeat(40);

const entry = (operator_id: number, address: string, over: Partial<WatchlistRow> = {}): WatchlistRow => ({
  id: operator_id,
  operator_id,
  operator_slug: `op${operator_id}`,
  address,
  on_penalty: true,
  on_resign: true,
  on_reward_shortfall: true,
  on_missed_seal: true,
  created_at: '2026-10-20T00:00:00Z',
  ...over,
});

const sources = (over: Partial<WatchEventSources> = {}): WatchEventSources => ({
  inputs: {
    penaltyEvents: async () => measuredValue([
      { address: A, epoch: 7, detectedAt: '2026-10-20T10:00:00Z' },
      { address: B, epoch: 7, detectedAt: '2026-10-20T10:00:00Z' },
    ]),
    sealingRows: async () => unmeasured('sealing not stubbed'),
  },
  resignations: async () => [],
  shortfalls: async () => [],
  ...over,
});

const opts = { lookbackMinutes: 180, missedSealStreak: 2, sealWindowEpochs: 10 };

describe('matchWatchEvents', () => {
  const ev = { kind: 'penalty' as const, address: A, key: '7', message: 'penalized.' };

  it('alerts every operator watching the address, once each', () => {
    const out = matchWatchEvents([entry(1, A), entry(2, A), entry(3, B)], [ev]);
    expect(out.map((o) => o.fingerprintKey)).toEqual([`1:${A}:penalty:7`, `2:${A}:penalty:7`]);
    expect(out[0]!.conditionType).toBe('watchlist_event');
  });
  it('drops events for unwatched addresses', () => {
    expect(matchWatchEvents([entry(1, B)], [ev])).toEqual([]);
  });
  it('a toggle that is off filters that event type only', () => {
    const w = entry(1, A, { on_penalty: false });
    expect(matchWatchEvents([w], [ev])).toEqual([]);
    expect(matchWatchEvents([w], [{ ...ev, kind: 'resign', key: '1' }])).toHaveLength(1);
  });
});

describe('collectWatchEvents', () => {
  it('returns only watched addresses (works with no registered node)', async () => {
    const { events } = await collectWatchEvents([entry(1, A)], sources(), opts);
    expect(events.map((e) => [e.kind, e.address])).toEqual([['penalty', A]]);
  });

  it('does not query a source nobody has toggled on', async () => {
    const penaltyEvents = vi.fn();
    await collectWatchEvents([entry(1, A, { on_penalty: false })], sources({ inputs: { penaltyEvents, sealingRows: async () => unmeasured('x') } }), opts);
    expect(penaltyEvents).not.toHaveBeenCalled();
  });

  it('collects resignations and reward shortfalls', async () => {
    const { events } = await collectWatchEvents(
      [entry(1, A)],
      sources({
        resignations: async () => [{ address: A, resigned_at: '2026-10-20T09:00:00Z' }],
        shortfalls: async () => [{ address: A, epoch: 9, shortfall_pct: '55.00' }],
      }),
      opts
    );
    expect(events.map((e) => e.kind).sort()).toEqual(['penalty', 'resign', 'reward_shortfall']);
  });

  it('missed-seal streak of watched address only; unmeasured sealing is skipped, not fatal', async () => {
    const rows = [
      { epoch: 3, address: A, assigned: 5, missed: 1 },
      { epoch: 2, address: A, assigned: 5, missed: 2 },
      { epoch: 1, address: A, assigned: 5, missed: 0 },
      ...[3, 2, 1].map((epoch) => ({ epoch, address: B, assigned: 5, missed: 0 })),
      ...[3, 2, 1].map((epoch) => ({ epoch, address: '0x' + 'c'.repeat(40), assigned: 5, missed: 0 })),
      ...[3, 2, 1].map((epoch) => ({ epoch, address: '0x' + 'd'.repeat(40), assigned: 5, missed: 0 })),
    ];
    const withRows = await collectWatchEvents(
      [entry(1, A, { on_penalty: false })],
      sources({ inputs: { penaltyEvents: async () => unmeasured('x'), sealingRows: async () => measuredValue(rows) } }),
      opts
    );
    expect(withRows.events).toHaveLength(1);
    expect(withRows.events[0]).toMatchObject({ kind: 'missed_seal', address: A, key: '3' });

    const none = await collectWatchEvents([entry(1, A)], sources(), opts);
    expect(none.skipped.some((s) => s.startsWith('missed_seal'))).toBe(true);
    expect(none.events.some((e) => e.kind === 'missed_seal')).toBe(false);
  });

  it('unmeasured penalties are skipped with a reason, never read as no events', async () => {
    const { events, skipped } = await collectWatchEvents(
      [entry(1, A)],
      sources({ inputs: { penaltyEvents: async () => unmeasured('table missing'), sealingRows: async () => unmeasured('x') } }),
      opts
    );
    expect(events).toEqual([]);
    expect(skipped[0]).toContain('table missing');
  });
});

describe('runWatchlistAlerts', () => {
  it('fires through the injected alert path and counts sends', async () => {
    const fire = vi.fn().mockResolvedValueOnce(5).mockResolvedValueOnce(null);
    const res = await runWatchlistAlerts({
      entries: async () => [entry(1, A), entry(2, A)],
      sources: sources(),
      fire,
      options: opts,
    });
    expect(fire).toHaveBeenCalledTimes(2);
    expect(res).toMatchObject({ watched: 2, events: 1, sent: 1 });
  });

  it('does nothing for an empty watchlist', async () => {
    const fire = vi.fn();
    const res = await runWatchlistAlerts({ entries: async () => [], sources: sources(), fire, options: opts });
    expect(fire).not.toHaveBeenCalled();
    expect(res.events).toBe(0);
  });
});
