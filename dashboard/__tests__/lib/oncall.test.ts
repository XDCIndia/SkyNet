/**
 * Unit tests for the on-call rotation engine (#637).
 *
 * Covers the acceptance criteria that live in lib/oncall.ts:
 * - rotation index advances per handoff, never per query
 * - round-robin fairness (equal shift counts over N rotations)
 * - overrides take precedence over base layers and expire automatically
 * - layer precedence (highest started layer_index wins)
 * - handoffs stay at the same local wall-clock time across DST transitions
 * - DB-backed resolution (getCurrentOnCall) and fire-time alert routing
 *   (deliverToOnCallSchedule)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  resolveOnCall,
  listUpcomingShifts,
  shiftIndexAt,
  handoffInstant,
  handoffIntervalDays,
  isValidTimeZone,
  validateScheduleInput,
  validateOverrideInput,
  getCurrentOnCall,
  deliverToOnCallSchedule,
  type OnCallLayer,
} from '@/lib/oncall';
import { mockQuery } from '@/lib/test-utils';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const NY = 'America/New_York';

function layer(partial: Partial<OnCallLayer>): OnCallLayer {
  return {
    layerIndex: 0,
    rotationType: 'daily',
    participants: [{ user: 'alice' }, { user: 'bob' }],
    startAt: '2024-01-01T00:00:00.000Z',
    handoffIntervalDays: 1,
    ...partial,
  };
}

describe('on-call rotation engine (#637)', () => {
  describe('shiftIndexAt — index advances per handoff, not per query', () => {
    const l = layer({});

    it('returns -1 before the layer starts', () => {
      expect(shiftIndexAt(l, 'UTC', new Date('2023-12-31T23:59:59Z'))).toBe(-1);
    });

    it('stays constant within a shift however often it is queried', () => {
      const at1 = new Date('2024-01-02T00:00:01Z');
      const at2 = new Date('2024-01-02T12:00:00Z');
      const at3 = new Date('2024-01-02T23:59:59Z');
      expect(shiftIndexAt(l, 'UTC', at1)).toBe(1);
      expect(shiftIndexAt(l, 'UTC', at2)).toBe(1);
      expect(shiftIndexAt(l, 'UTC', at3)).toBe(1);
    });

    it('advances exactly at the handoff instant', () => {
      expect(shiftIndexAt(l, 'UTC', new Date('2024-01-02T00:00:00Z'))).toBe(1);
      expect(shiftIndexAt(l, 'UTC', new Date('2024-01-03T00:00:00Z'))).toBe(2);
    });

    it('computes far-future indexes without iterating every handoff', () => {
      // 2025-01-01 is exactly 366 days after 2024-01-01 (leap year).
      expect(shiftIndexAt(l, 'UTC', new Date('2025-01-01T00:00:00Z'))).toBe(366);
    });
  });

  describe('resolveOnCall — round robin', () => {
    it('rotates participants in order, one per handoff', () => {
      const l = layer({ participants: [{ user: 'alice' }, { user: 'bob' }, { user: 'carol' }] });
      const schedule = { timeZone: 'UTC' };
      expect(resolveOnCall(schedule, [l], [], new Date('2024-01-01T12:00:00Z')).participant?.user).toBe('alice');
      expect(resolveOnCall(schedule, [l], [], new Date('2024-01-02T12:00:00Z')).participant?.user).toBe('bob');
      expect(resolveOnCall(schedule, [l], [], new Date('2024-01-03T12:00:00Z')).participant?.user).toBe('carol');
      expect(resolveOnCall(schedule, [l], [], new Date('2024-01-04T12:00:00Z')).participant?.user).toBe('alice');
    });

    it('is fair: equal shift counts over N full rotations', () => {
      const participants = [{ user: 'alice' }, { user: 'bob' }, { user: 'carol' }];
      const l = layer({ participants });
      const schedule = { timeZone: 'UTC' };
      const counts: Record<string, number> = { alice: 0, bob: 0, carol: 0 };

      // 30 consecutive days = 10 full rotations of 3 participants.
      for (let day = 0; day < 30; day++) {
        const at = new Date(Date.UTC(2024, 0, 1 + day, 12, 0, 0));
        const resolved = resolveOnCall(schedule, [l], [], at);
        counts[resolved.participant!.user]!++;
      }
      expect(counts).toEqual({ alice: 10, bob: 10, carol: 10 });
    });

    it('reports the current shift start and next handoff', () => {
      const l = layer({});
      const resolved = resolveOnCall({ timeZone: 'UTC' }, [l], [], new Date('2024-01-05T06:00:00Z'));
      expect(resolved.source).toBe('layer');
      expect(resolved.shiftIndex).toBe(4);
      expect(resolved.shiftStartAt?.toISOString()).toBe('2024-01-05T00:00:00.000Z');
      expect(resolved.nextHandoffAt?.toISOString()).toBe('2024-01-06T00:00:00.000Z');
    });

    it('returns nobody when no layer has started', () => {
      const l = layer({ startAt: '2030-01-01T00:00:00Z' });
      const resolved = resolveOnCall({ timeZone: 'UTC' }, [l], [], new Date('2024-06-01T00:00:00Z'));
      expect(resolved.participant).toBeNull();
      expect(resolved.source).toBe('none');
    });
  });

  describe('resolveOnCall — overrides', () => {
    const l = layer({});
    const schedule = { timeZone: 'UTC' };
    const override = {
      userRef: 'carol',
      startsAt: '2024-01-10T00:00:00Z',
      endsAt: '2024-01-12T00:00:00Z',
      reason: 'PTO swap',
    };

    it('takes precedence over the base layer while active', () => {
      const resolved = resolveOnCall(schedule, [l], [override], new Date('2024-01-11T12:00:00Z'));
      expect(resolved.participant?.user).toBe('carol');
      expect(resolved.source).toBe('override');
      expect(resolved.nextHandoffAt?.toISOString()).toBe('2024-01-12T00:00:00.000Z');
    });

    it('expires automatically — ends_at hands back to the base rotation', () => {
      const resolved = resolveOnCall(schedule, [l], [override], new Date('2024-01-12T00:00:00Z'));
      expect(resolved.source).toBe('layer');
      // 11 days after 2024-01-01 → index 11 → bob.
      expect(resolved.participant?.user).toBe('bob');
    });

    it('ignores overrides that have not started yet', () => {
      const resolved = resolveOnCall(schedule, [l], [override], new Date('2024-01-05T12:00:00Z'));
      expect(resolved.source).toBe('layer');
      expect(resolved.participant?.user).toBe('alice'); // index 4 → even
    });

    it('prefers the most recently started override when windows overlap', () => {
      const later = { ...override, userRef: 'dave', startsAt: '2024-01-11T00:00:00Z' };
      const resolved = resolveOnCall(schedule, [l], [override, later], new Date('2024-01-11T12:00:00Z'));
      expect(resolved.participant?.user).toBe('dave');
    });
  });

  describe('resolveOnCall — layer precedence', () => {
    const base = layer({ participants: [{ user: 'alice' }], layerIndex: 0 });
    const top = layer({
      participants: [{ user: 'bob' }],
      layerIndex: 1,
      startAt: '2024-02-01T00:00:00Z',
    });
    const schedule = { timeZone: 'UTC' };

    it('serves the lower layer until the higher one starts', () => {
      const resolved = resolveOnCall(schedule, [base, top], [], new Date('2024-01-15T12:00:00Z'));
      expect(resolved.participant?.user).toBe('alice');
      expect(resolved.layerIndex).toBe(0);
    });

    it('the highest started layer wins', () => {
      const resolved = resolveOnCall(schedule, [base, top], [], new Date('2024-02-15T12:00:00Z'));
      expect(resolved.participant?.user).toBe('bob');
      expect(resolved.layerIndex).toBe(1);
    });
  });

  describe('handoffs across DST transitions', () => {
    // Friday 09:00 America/New_York, starting 2024-03-01 (EST, UTC-5).
    const weekly = layer({
      rotationType: 'weekly',
      handoffIntervalDays: 7,
      startAt: '2024-03-01T14:00:00.000Z', // 09:00 EST
    });

    it('keeps weekly handoffs at 09:00 local across spring-forward', () => {
      // DST begins 2024-03-10; the 2024-03-15 handoff must read 09:00 EDT.
      expect(handoffInstant(weekly, NY, 1).toISOString()).toBe('2024-03-08T14:00:00.000Z'); // 09:00 EST
      expect(handoffInstant(weekly, NY, 2).toISOString()).toBe('2024-03-15T13:00:00.000Z'); // 09:00 EDT
      expect(handoffInstant(weekly, NY, 3).toISOString()).toBe('2024-03-22T13:00:00.000Z'); // 09:00 EDT
    });

    it('resolves the correct member and next handoff across the transition', () => {
      const schedule = { timeZone: NY };
      const l = layer({
        rotationType: 'weekly',
        handoffIntervalDays: 7,
        startAt: '2024-03-01T14:00:00.000Z',
        participants: [{ user: 'alice' }, { user: 'bob' }, { user: 'carol' }],
      });

      // Before the Mar 15 09:00 EDT handoff: still bob (shift 1).
      const before = resolveOnCall(schedule, [l], [], new Date('2024-03-15T12:59:59Z'));
      expect(before.participant?.user).toBe('bob');
      expect(before.nextHandoffAt?.toISOString()).toBe('2024-03-15T13:00:00.000Z');

      // After it: carol (shift 2).
      const after = resolveOnCall(schedule, [l], [], new Date('2024-03-15T13:00:01Z'));
      expect(after.participant?.user).toBe('carol');
    });

    it('keeps weekly handoffs at 09:00 local across fall-back', () => {
      // Friday 09:00 EDT starting 2024-10-25; DST ends 2024-11-03.
      const l = layer({
        rotationType: 'weekly',
        handoffIntervalDays: 7,
        startAt: '2024-10-25T13:00:00.000Z', // 09:00 EDT
      });
      expect(handoffInstant(l, NY, 1).toISOString()).toBe('2024-11-01T13:00:00.000Z'); // 09:00 EDT
      expect(handoffInstant(l, NY, 2).toISOString()).toBe('2024-11-08T14:00:00.000Z'); // 09:00 EST

      const schedule = { timeZone: NY };
      // Nov 8 13:30Z is 08:30 EST — the 09:00 handoff has not happened yet.
      expect(resolveOnCall(schedule, [l], [], new Date('2024-11-08T13:30:00Z')).shiftIndex).toBe(1);
      expect(resolveOnCall(schedule, [l], [], new Date('2024-11-08T14:30:00Z')).shiftIndex).toBe(2);
    });

    it('honors the schedule time zone, not UTC, for daily handoffs', () => {
      // Daily 09:00 New York: a 13:30Z winter query is 08:30 local (previous
      // shift), 14:30Z is 09:30 local (new shift).
      const l = layer({ rotationType: 'daily', handoffIntervalDays: 1, startAt: '2024-01-01T14:00:00.000Z' });
      const day1 = resolveOnCall({ timeZone: NY }, [l], [], new Date('2024-01-02T13:30:00Z')).shiftIndex;
      const day2 = resolveOnCall({ timeZone: NY }, [l], [], new Date('2024-01-02T14:30:00Z')).shiftIndex;
      expect(day2).toBe(day1! + 1);
    });
  });

  describe('custom rotation intervals', () => {
    it('handoffIntervalDays drives the cadence', () => {
      const l = layer({ rotationType: 'custom', handoffIntervalDays: 3 });
      expect(handoffIntervalDays(l)).toBe(3);
      expect(shiftIndexAt(l, 'UTC', new Date('2024-01-03T23:59:59Z'))).toBe(0);
      expect(shiftIndexAt(l, 'UTC', new Date('2024-01-04T00:00:00Z'))).toBe(1);
    });

    it('falls back to 1 day for invalid custom intervals', () => {
      expect(handoffIntervalDays(layer({ rotationType: 'custom', handoffIntervalDays: 0 }))).toBe(1);
    });
  });

  describe('listUpcomingShifts', () => {
    it('returns the shift timeline and annotates overridden shifts', () => {
      const l = layer({});
      const override = {
        userRef: 'carol',
        startsAt: '2024-01-03T00:00:00Z',
        endsAt: '2024-01-04T00:00:00Z',
      };
      const shifts = listUpcomingShifts(
        { timeZone: 'UTC' },
        [l],
        [override],
        new Date('2024-01-01T12:00:00Z'),
        4
      );
      expect(shifts.map((s) => s.participant.user)).toEqual(['alice', 'bob', 'carol', 'bob']);
      expect(shifts[2]!.overriddenBy).toBe('carol');
      expect(shifts[0]!.startsAt.toISOString()).toBe('2024-01-01T00:00:00.000Z');
      expect(shifts[0]!.endsAt.toISOString()).toBe('2024-01-02T00:00:00.000Z');
    });
  });

  describe('validation helpers', () => {
    it('accepts a valid schedule input', () => {
      expect(
        validateScheduleInput({
          name: 'primary',
          timeZone: NY,
          layers: [{ rotationType: 'weekly', participants: ['alice', 'bob'], startAt: '2024-01-01T00:00:00Z' }],
        })
      ).toBeNull();
    });

    it('rejects an invalid IANA time zone', () => {
      expect(
        validateScheduleInput({
          name: 'primary',
          timeZone: 'Mars/Olympus_Mons',
          layers: [{ participants: ['alice'], startAt: '2024-01-01T00:00:00Z' }],
        })
      ).toMatch(/time zone/i);
    });

    it('rejects custom rotations without a positive interval', () => {
      expect(
        validateScheduleInput({
          name: 'primary',
          layers: [{ rotationType: 'custom', participants: ['alice'], startAt: '2024-01-01T00:00:00Z', handoffIntervalDays: 0 }],
        })
      ).toMatch(/handoffIntervalDays/);
    });

    it('rejects overrides whose window is empty or inverted', () => {
      expect(validateOverrideInput({ userRef: 'a', startsAt: '2024-01-02', endsAt: '2024-01-01' })).toMatch(/endsAt/);
      expect(validateOverrideInput({ userRef: 'a', startsAt: '2024-01-01', endsAt: '2024-01-02' })).toBeNull();
    });

    it('validates IANA zones via isValidTimeZone', () => {
      expect(isValidTimeZone('UTC')).toBe(true);
      expect(isValidTimeZone(NY)).toBe(true);
      expect(isValidTimeZone('not-a-zone')).toBe(false);
    });
  });

  describe('DB-backed resolution and fire-time routing', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      vi.useFakeTimers();
      // 2024-06-15 is 166 days after 2024-01-01 → shift 166 → alice (even).
      vi.setSystemTime(new Date('2024-06-15T12:00:00Z'));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const scheduleRow = { id: 7, name: 'primary', description: null, time_zone: 'UTC', is_active: true };
    const layerRow = {
      id: 1,
      schedule_id: 7,
      layer_index: 0,
      rotation_type: 'daily',
      participants: [
        { user: 'alice', contact: { type: 'slack', webhookUrl: 'https://hooks.slack.com/oncall' } },
        { user: 'bob' },
      ],
      start_at: '2024-01-01T00:00:00.000Z',
      handoff_interval_days: 1,
    };

    function mockScheduleQueries(overrides: any[] = []) {
      mockQuery
        .mockResolvedValueOnce({ rows: [scheduleRow] })
        .mockResolvedValueOnce({ rows: [layerRow] })
        .mockResolvedValueOnce({ rows: overrides });
    }

    it('getCurrentOnCall resolves the active member from DB rows', async () => {
      mockScheduleQueries();

      const resolved = await getCurrentOnCall(7);

      expect(resolved).not.toBeNull();
      expect(resolved!.schedule.name).toBe('primary');
      expect(resolved!.current.participant?.user).toBe('alice');
      expect(resolved!.current.source).toBe('layer');
      expect(resolved!.upcoming.length).toBe(10);
      expect(resolved!.upcoming[0]!.participant.user).toBe('alice');
      expect(resolved!.upcoming[1]!.participant.user).toBe('bob');
    });

    it('getCurrentOnCall applies active overrides from the DB', async () => {
      mockScheduleQueries([
        {
          id: 5,
          schedule_id: 7,
          user_ref: 'carol',
          starts_at: '2024-06-14T00:00:00.000Z',
          ends_at: '2024-06-16T00:00:00.000Z',
          reason: 'PTO',
        },
      ]);

      const resolved = await getCurrentOnCall(7);
      expect(resolved!.current.participant?.user).toBe('carol');
      expect(resolved!.current.source).toBe('override');
      expect(resolved!.current.nextHandoffAt?.toISOString()).toBe('2024-06-16T00:00:00.000Z');
    });

    it('getCurrentOnCall returns null for a missing schedule', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });
      expect(await getCurrentOnCall(999)).toBeNull();
    });

    it('deliverToOnCallSchedule forwards to the active member contact at fire time', async () => {
      mockScheduleQueries();
      mockFetch.mockResolvedValue({ ok: true });

      const ok = await deliverToOnCallSchedule(
        { scheduleId: 7 },
        { severity: 'critical', title: 'Node offline', message: 'no heartbeat', status: 'active' }
      );

      expect(ok).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][0]).toBe('https://hooks.slack.com/oncall');
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.text).toContain('[ON-CALL alice]');
    });

    it('deliverToOnCallSchedule fails cleanly when the active member has no contact', async () => {
      // Odd day → bob, who has no contact configured.
      vi.setSystemTime(new Date('2024-06-16T12:00:00Z'));
      mockScheduleQueries();

      const ok = await deliverToOnCallSchedule(
        { scheduleId: 7 },
        { severity: 'critical', title: 't', message: 'm' }
      );

      expect(ok).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('deliverToOnCallSchedule returns false for a missing schedule without throwing', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });
      const ok = await deliverToOnCallSchedule(
        { scheduleId: 999 },
        { severity: 'warning', title: 't', message: 'm' }
      );
      expect(ok).toBe(false);
    });
  });
});
