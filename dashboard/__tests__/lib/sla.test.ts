/**
 * Tests for issue #435 — SLA & Compliance Reporting Suite.
 *
 * Covers the pure evaluation/period/export logic, the DB-backed breach
 * detection flow (with the global @/lib/db mock), the dependency-free PDF
 * generator (structure + xref offsets), and a static guard on migration 154.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { mockQuery } from '@/lib/test-utils';
import {
  passesThreshold,
  computeAttainment,
  isBreached,
  periodBounds,
  validateSlaInput,
  sampleCounts,
  evaluateSla,
  createSla,
  buildReportCsv,
  csvEscapeField,
  reportToLines,
  parseHexColor,
  sanitizePdfText,
  buildPdfDocument,
  buildReportPdf,
  AVAILABILITY_BUCKET_SECONDS,
  MIN_WINDOW_SECONDS,
  MAX_WINDOW_SECONDS,
  type SlaDefinition,
  type SlaReportData,
} from '@/lib/sla';

// ─────────────────────────────────────────────────────────────
// Pure evaluation logic
// ─────────────────────────────────────────────────────────────

describe('passesThreshold / computeAttainment / isBreached (#435)', () => {
  it('applies gte and lte comparators inclusively', () => {
    expect(passesThreshold(99, 'gte', 99)).toBe(true);
    expect(passesThreshold(98.9, 'gte', 99)).toBe(false);
    expect(passesThreshold(200, 'lte', 200)).toBe(true);
    expect(passesThreshold(201, 'lte', 200)).toBe(false);
  });

  it('computes attainment as passing/total percentage rounded to 2dp', () => {
    expect(computeAttainment(3, 3)).toBe(100);
    expect(computeAttainment(3, 1)).toBe(33.33);
    expect(computeAttainment(288, 287)).toBe(99.65);
  });

  it('treats zero samples as 0% — absent telemetry is not compliance', () => {
    expect(computeAttainment(0, 0)).toBe(0);
    expect(isBreached(computeAttainment(0, 0), 99.9)).toBe(true);
  });

  it('clamps passing counts to the sample count', () => {
    expect(computeAttainment(2, 5)).toBe(100);
  });

  it('breaches strictly below target', () => {
    expect(isBreached(99.89, 99.9)).toBe(true);
    expect(isBreached(99.9, 99.9)).toBe(false);
    expect(isBreached(100, 99.9)).toBe(false);
  });
});

describe('validateSlaInput (#435)', () => {
  const valid = {
    name: 'fleet availability',
    metric: 'availability',
    comparator: 'gte',
    threshold: 0,
    targetPercent: 99.9,
    windowSeconds: 86400,
    reportSchedule: 'weekly',
    nodeId: null,
  };

  it('accepts a complete valid definition', () => {
    expect(validateSlaInput(valid)).toBeNull();
  });

  it('rejects bad names, metrics, comparators and schedules', () => {
    expect(validateSlaInput({ name: '' })).toMatch(/name/);
    expect(validateSlaInput({ name: 'x'.repeat(201) })).toMatch(/name/);
    expect(validateSlaInput({ metric: 'cpu' })).toMatch(/metric/);
    expect(validateSlaInput({ comparator: 'gt' })).toMatch(/comparator/);
    expect(validateSlaInput({ reportSchedule: 'hourly' })).toMatch(/reportSchedule/);
  });

  it('enforces target and window bounds', () => {
    expect(validateSlaInput({ targetPercent: 0 })).toMatch(/targetPercent/);
    expect(validateSlaInput({ targetPercent: 100.1 })).toMatch(/targetPercent/);
    expect(validateSlaInput({ targetPercent: 100 })).toBeNull();
    expect(validateSlaInput({ windowSeconds: MIN_WINDOW_SECONDS - 1 })).toMatch(/windowSeconds/);
    expect(validateSlaInput({ windowSeconds: MAX_WINDOW_SECONDS + 1 })).toMatch(/windowSeconds/);
    expect(validateSlaInput({ windowSeconds: MIN_WINDOW_SECONDS })).toBeNull();
  });

  it('validates nodeId as a UUID or null', () => {
    expect(validateSlaInput({ nodeId: 'not-a-uuid' })).toMatch(/nodeId/);
    expect(validateSlaInput({ nodeId: null })).toBeNull();
    expect(validateSlaInput({ nodeId: '123e4567-e89b-12d3-a456-426614174000' })).toBeNull();
  });
});

describe('periodBounds (#435)', () => {
  it('daily returns the previous UTC day', () => {
    const { start, end } = periodBounds('daily', new Date('2026-07-26T17:49:00Z'));
    expect(start.toISOString()).toBe('2026-07-25T00:00:00.000Z');
    expect(end.toISOString()).toBe('2026-07-26T00:00:00.000Z');
  });

  it('weekly returns the previous ISO week (Monday to Monday)', () => {
    // 2026-07-26 is a Sunday.
    const { start, end } = periodBounds('weekly', new Date('2026-07-26T17:49:00Z'));
    expect(end.toISOString()).toBe('2026-07-20T00:00:00.000Z'); // Monday
    expect(start.toISOString()).toBe('2026-07-13T00:00:00.000Z'); // previous Monday
  });

  it('weekly on a Monday returns the week that just ended', () => {
    const { start, end } = periodBounds('weekly', new Date('2026-07-27T00:00:00Z'));
    expect(end.toISOString()).toBe('2026-07-27T00:00:00.000Z');
    expect(start.toISOString()).toBe('2026-07-20T00:00:00.000Z');
  });

  it('monthly returns the previous calendar month', () => {
    const { start, end } = periodBounds('monthly', new Date('2026-07-26T17:49:00Z'));
    expect(start.toISOString()).toBe('2026-06-01T00:00:00.000Z');
    expect(end.toISOString()).toBe('2026-07-01T00:00:00.000Z');
  });

  it('monthly rolls across the year boundary', () => {
    const { start, end } = periodBounds('monthly', new Date('2027-01-15T00:00:00Z'));
    expect(start.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(end.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});

// ─────────────────────────────────────────────────────────────
// DB-backed evaluation (mocked @/lib/db)
// ─────────────────────────────────────────────────────────────

function slaDef(overrides: Partial<SlaDefinition> = {}): SlaDefinition {
  return {
    id: 7,
    name: 'fleet availability',
    description: null,
    nodeId: null,
    metric: 'availability',
    comparator: 'gte',
    threshold: 0,
    targetPercent: 99,
    windowSeconds: 3600,
    reportSchedule: 'none',
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('sampleCounts (#435)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('measures availability as occupied 5-minute buckets over the window', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ occupied_buckets: '3' }] });
    const start = new Date('2026-07-26T10:00:00Z');
    const end = new Date('2026-07-26T11:00:00Z');
    const { sampleCount, passingCount } = await sampleCounts(slaDef(), start, end);
    expect(sampleCount).toBe(3600 / AVAILABILITY_BUCKET_SECONDS); // 12 buckets
    expect(passingCount).toBe(3);

    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('node_metrics');
    expect(params).toEqual([start.toISOString(), end.toISOString()]);
  });

  it('adds a node filter for per-node SLAs', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ occupied_buckets: '1' }] });
    const def = slaDef({ nodeId: '123e4567-e89b-12d3-a456-426614174000' });
    await sampleCounts(def, new Date('2026-07-26T10:00:00Z'), new Date('2026-07-26T11:00:00Z'));
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('node_id = $3');
    expect(params[2]).toBe(def.nodeId);
  });

  it('computes occupied buckets via a GROUP BY HashAggregate, not a sorted DISTINCT (#805)', async () => {
    // #805: `COUNT(DISTINCT to_timestamp(expr))` forces Postgres to sort
    // every row in the window before it can de-duplicate bucket values —
    // verified via EXPLAIN (ANALYZE, BUFFERS) to spill a ~95-118MB external
    // merge sort on a multi-day, fleet-wide window. Grouping in a subquery
    // lets the planner use a HashAggregate instead (bounded by the number of
    // distinct buckets, not row count). Assert the query shape directly so a
    // reintroduced scalar COUNT(DISTINCT ...) fails here even though the
    // function would still return a correct count.
    mockQuery.mockResolvedValueOnce({ rows: [{ occupied_buckets: '3' }] });
    await sampleCounts(slaDef(), new Date('2026-07-26T10:00:00Z'), new Date('2026-07-26T11:00:00Z'));
    const [sql] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).not.toMatch(/COUNT\(\s*DISTINCT/i);
    expect(sql).toMatch(/GROUP BY/i);
  });

  it('counts threshold-passing samples for value metrics', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ sample_count: '20', passing_count: '19' }] });
    const def = slaDef({ metric: 'rpc_latency_ms', comparator: 'lte', threshold: 250 });
    const { sampleCount, passingCount } = await sampleCounts(
      def, new Date('2026-07-26T10:00:00Z'), new Date('2026-07-26T11:00:00Z')
    );
    expect(sampleCount).toBe(20);
    expect(passingCount).toBe(19);
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('rpc_latency_ms <= $3');
    expect(params[2]).toBe(250);
  });
});

describe('evaluateSla (#435)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('records a breach and raises a deduped critical alert on failure', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ occupied_buckets: '1' }] }) // 1/12 buckets = 8.33%
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })             // breach insert
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });            // alert upsert

    const evaluation = await evaluateSla(slaDef(), new Date('2026-07-26T11:00:00Z'));
    expect(evaluation.breached).toBe(true);
    expect(evaluation.attainedPercent).toBe(8.33);

    const [breachSql, breachParams] = mockQuery.mock.calls[1] as [string, unknown[]];
    expect(breachSql).toContain('INSERT INTO skynet.sla_breaches');
    expect(breachSql).toContain('ON CONFLICT ON CONSTRAINT sla_breaches_unique DO NOTHING');
    expect(breachParams[0]).toBe(7);

    const [alertSql, alertParams] = mockQuery.mock.calls[2] as [string, unknown[]];
    expect(alertSql).toContain('INSERT INTO skynet.alerts');
    expect(alertSql).toContain("'critical'");
    expect(alertParams[2]).toBe('sla-breach-7');
  });

  it('resolves open breaches and the alert on recovery', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ occupied_buckets: '12' }] }) // 100%
      .mockResolvedValueOnce({ rows: [], rowCount: 2 })              // resolve breaches
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });             // resolve alert

    const evaluation = await evaluateSla(slaDef(), new Date('2026-07-26T11:00:00Z'));
    expect(evaluation.breached).toBe(false);

    const [resolveSql, resolveParams] = mockQuery.mock.calls[1] as [string, unknown[]];
    expect(resolveSql).toContain("status = 'resolved'");
    expect(resolveParams[0]).toBe(7);

    const [alertSql, alertParams] = mockQuery.mock.calls[2] as [string, unknown[]];
    expect(alertSql).toContain('UPDATE skynet.alerts');
    expect(alertParams[0]).toBe('sla-breach-7');
  });

  it('survives a missing alerts table (fire-and-forget)', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ occupied_buckets: '0' }] })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockRejectedValueOnce(new Error('relation skynet.alerts does not exist'));

    await expect(evaluateSla(slaDef(), new Date('2026-07-26T11:00:00Z')))
      .resolves.toMatchObject({ breached: true, attainedPercent: 0 });
  });
});

describe('createSla (#435)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('inserts and maps the definition row', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        id: 3,
        name: 'sync',
        description: null,
        node_id: null,
        metric: 'sync_percent',
        comparator: 'gte',
        threshold: 99,
        target_percent: 99.5,
        window_seconds: 86400,
        report_schedule: 'daily',
        enabled: true,
        created_at: '2026-07-26T00:00:00Z',
        updated_at: '2026-07-26T00:00:00Z',
      }],
    });

    const sla = await createSla({
      name: 'sync',
      metric: 'sync_percent',
      comparator: 'gte',
      threshold: 99,
      targetPercent: 99.5,
      windowSeconds: 86400,
      reportSchedule: 'daily',
    });

    expect(sla.id).toBe(3);
    expect(sla.targetPercent).toBe(99.5);
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO skynet.sla_definitions');
    expect(params[0]).toBe('sync');
    expect(params[8]).toBe('daily');
  });
});

// ─────────────────────────────────────────────────────────────
// CSV export
// ─────────────────────────────────────────────────────────────

function sampleReport(): SlaReportData {
  return {
    scope: 'fleet',
    generatedAt: '2026-07-26T12:00:00.000Z',
    periodStart: '2026-06-26T12:00:00.000Z',
    periodEnd: '2026-07-26T12:00:00.000Z',
    slas: [
      {
        slaId: 1,
        name: 'Fleet "five nines" availability',
        nodeId: null,
        metric: 'availability',
        comparator: 'gte',
        threshold: 0,
        targetPercent: 99.9,
        attainedPercent: 99.95,
        sampleCount: 8640,
        passingCount: 8636,
        breachCount: 0,
        openBreaches: 0,
        status: 'met',
        breaches: [],
      },
      {
        slaId: 2,
        name: 'RPC latency',
        nodeId: '123e4567-e89b-12d3-a456-426614174000',
        metric: 'rpc_latency_ms',
        comparator: 'lte',
        threshold: 250,
        targetPercent: 99,
        attainedPercent: 97.5,
        sampleCount: 1000,
        passingCount: 975,
        breachCount: 2,
        openBreaches: 1,
        status: 'breached',
        breaches: [],
      },
    ],
  };
}

describe('CSV export (#435)', () => {
  it('escapes fields per RFC 4180', () => {
    expect(csvEscapeField('plain')).toBe('plain');
    expect(csvEscapeField('with,comma')).toBe('"with,comma"');
    expect(csvEscapeField('with "quote"')).toBe('"with ""quote"""');
  });

  it('builds a header plus one row per SLA entry', () => {
    const csv = buildReportCsv(sampleReport());
    const lines = csv.trim().split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('sla_name');
    // The quoted name round-trips through a CSV parser.
    expect(lines[1]).toContain('"Fleet ""five nines"" availability"');
    expect(lines[1]).toContain('met');
    expect(lines[2]).toContain('breached');
    expect(lines[2]).toContain('97.5');
  });
});

// ─────────────────────────────────────────────────────────────
// PDF export
// ─────────────────────────────────────────────────────────────

describe('PDF helpers (#435)', () => {
  it('parses #rrggbb into 0..1 RGB components', () => {
    expect(parseHexColor('#2563eb')).toEqual([
      expect.closeTo(0x25 / 255, 5),
      expect.closeTo(0x63 / 255, 5),
      expect.closeTo(0xeb / 255, 5),
    ]);
    expect(parseHexColor('2563eb')).toBeNull();
    expect(parseHexColor('#fff')).toBeNull();
  });

  it('sanitizes characters the core Helvetica font cannot encode', () => {
    expect(sanitizePdfText('plain ascii')).toBe('plain ascii');
    expect(sanitizePdfText('“quoted” — dash…')).toBe('"quoted" - dash...');
    // The emoji's UTF-16 surrogate pair is replaced code-unit by code-unit.
    expect(sanitizePdfText('emoji 🎉')).toBe('emoji ??');
  });
});

describe('buildPdfDocument (#435)', () => {
  const branding = { orgName: 'Acme Staking', accent: [1, 0, 0] as [number, number, number], footer: 'Internal use only' };

  it('produces a structurally valid single-page PDF', () => {
    const pdf = buildPdfDocument('Test Report', [{ text: 'hello' }], branding);
    const text = pdf.toString('latin1');

    expect(text.startsWith('%PDF-1.4\n')).toBe(true);
    expect(text.endsWith('%%EOF')).toBe(true);
    expect(text).toContain('/Type /Catalog');
    expect(text).toContain('/Count 1');
    expect(text).toContain('/BaseFont /Helvetica-Bold');
    expect(text).toContain('(Acme Staking)');
    expect(text).toContain('(hello)');
    expect(text).toContain('(Internal use only - page 1/1)');
  });

  it('escapes PDF string delimiters in content', () => {
    const pdf = buildPdfDocument('T', [{ text: 'a (b) \\ c' }], branding);
    expect(pdf.toString('latin1')).toContain('(a \\(b\\) \\\\ c)');
  });

  it('paginates long reports and keeps xref offsets accurate', () => {
    const lines = Array.from({ length: 200 }, (_, i) => ({ text: `line ${i}` }));
    const pdf = buildPdfDocument('Long', lines, branding);
    const text = pdf.toString('latin1');

    const pageCount = (text.match(/\/Type \/Page[^s]/g) ?? []).length;
    expect(pageCount).toBeGreaterThan(1);
    expect(text).toContain(`/Count ${pageCount}`);

    // Validate xref: startxref points at the xref table, and every object's
    // recorded offset matches its actual byte position.
    const startxref = Number(/startxref\n(\d+)\n%%EOF$/.exec(text)![1]);
    expect(text.slice(startxref, startxref + 4)).toBe('xref');

    const xrefSection = text.slice(startxref);
    const entries = [...xrefSection.matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    const objectCount = Number(/<< \/Size (\d+) \/Root/.exec(text)![1]) - 1;
    expect(entries).toHaveLength(objectCount);
    entries.forEach((offset, i) => {
      expect(text.slice(offset, offset + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`);
    });
  });

  it('renders a full report with white-label branding', () => {
    const pdf = buildReportPdf(sampleReport(), branding);
    const text = pdf.toString('latin1');
    expect(text).toContain('(Acme Staking)');
    expect(text).toContain('Consolidated fleet SLA report');
    expect(text).toContain('BREACHED');
    // Brand color components appear in the content stream operators.
    expect(text).toContain('1.000 0.000 0.000 RG');
  });
});

// ─────────────────────────────────────────────────────────────
// Migration guard
// ─────────────────────────────────────────────────────────────

describe('migration 154 — SLA & compliance tables (#435)', () => {
  const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
  const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '154_sla_compliance.up.sql'), 'utf-8');
  const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '154_sla_compliance.down.sql'), 'utf-8');

  it('creates the three tables the app writes', () => {
    for (const table of ['sla_definitions', 'sla_breaches', 'sla_reports']) {
      expect(upSql, `missing table ${table}`).toMatch(
        new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+skynet\\.${table}\\b`, 'i')
      );
    }
  });

  it('constrains metrics, comparators and schedules to the app enums', () => {
    for (const metric of ['availability', 'sync_percent', 'rpc_latency_ms', 'peer_count']) {
      expect(upSql, `missing metric ${metric}`).toContain(`'${metric}'`);
    }
    for (const comparator of ['gte', 'lte']) {
      expect(upSql).toContain(`'${comparator}'`);
    }
    for (const schedule of ['none', 'daily', 'weekly', 'monthly']) {
      expect(upSql).toContain(`'${schedule}'`);
    }
  });

  it('dedupes breaches per (sla_id, window_end) for idempotent evaluation', () => {
    expect(upSql).toMatch(/UNIQUE\s*\(\s*sla_id\s*,\s*window_end\s*\)/i);
  });

  it('references nodes and cascades definition deletion', () => {
    expect(upSql).toMatch(/REFERENCES\s+skynet\.nodes\s*\(\s*id\s*\)/i);
    expect(upSql).toMatch(/REFERENCES\s+skynet\.sla_definitions\s*\(\s*id\s*\)\s+ON\s+DELETE\s+CASCADE/i);
  });

  it('ships a paired down migration that drops all three tables', () => {
    for (const table of ['sla_reports', 'sla_breaches', 'sla_definitions']) {
      expect(downSql).toMatch(new RegExp(`DROP\\s+TABLE\\s+IF\\s+EXISTS\\s+skynet\\.${table}`, 'i'));
    }
  });
});
