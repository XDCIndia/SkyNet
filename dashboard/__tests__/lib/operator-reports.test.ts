import { describe, it, expect } from 'vitest';
import {
  buildOperatorReportPdf,
  buildReportEmailSubject,
  buildReportEmailText,
  buildReportLines,
  computeUptimePercent,
  isSubscriptionDue,
  monthlyPeriodBounds,
  periodLabel,
  reportFileName,
  validateSubscriptionInput,
  type MasternodeReportSection,
  type OperatorReportData,
} from '@/lib/operator-reports';

function makeSection(overrides: Partial<MasternodeReportSection> = {}): MasternodeReportSection {
  return {
    nodeId: 'node-1',
    nodeName: 'acme-mn-01',
    coinbase: '0xabc123',
    uptimePercent: 99.95,
    slaTargetPercent: 99.9,
    slaMet: true,
    rewardWei: '1000000000000000000000',
    rewardXdc: '1000',
    rewardUsd: '50.00',
    epochCount: 42,
    alertsTriggered: 3,
    criticalAlerts: 1,
    topAlerts: ['Block Hash Divergence at #90000000'],
    ...overrides,
  };
}

function makeData(overrides: Partial<OperatorReportData> = {}): OperatorReportData {
  const sections = overrides.sections ?? [makeSection()];
  return {
    operatorName: 'Acme Ops',
    email: 'ops@acme.example',
    generatedAt: '2026-07-01T00:10:00.000Z',
    periodStart: '2026-06-01T00:00:00.000Z',
    periodEnd: '2026-07-01T00:00:00.000Z',
    slaTargetPercent: 99.9,
    priceUsd: 0.05,
    priceSource: 'env',
    sections,
    totals: {
      masternodeCount: sections.length,
      slaBreaches: sections.filter((s) => s.slaMet === false).length,
      rewardWei: '1000000000000000000000',
      rewardXdc: '1000',
      rewardUsd: '50.00',
      epochCount: 42,
      alertsTriggered: 3,
      criticalAlerts: 1,
    },
    ...overrides,
  };
}

describe('operator-reports: validateSubscriptionInput', () => {
  it('accepts a valid full input', () => {
    expect(
      validateSubscriptionInput({
        operatorId: 1,
        email: 'ops@acme.example',
        schedule: 'monthly',
        dayOfMonth: 1,
        slaTargetPercent: 99.9,
      }),
    ).toBeNull();
  });

  it('rejects malformed emails', () => {
    expect(validateSubscriptionInput({ email: 'not-an-email' })).toMatch(/email/);
    expect(validateSubscriptionInput({ email: '' })).toMatch(/email/);
    expect(validateSubscriptionInput({ email: 'a@b' })).toMatch(/email/);
  });

  it('rejects out-of-range dayOfMonth', () => {
    expect(validateSubscriptionInput({ dayOfMonth: 0 })).toMatch(/dayOfMonth/);
    expect(validateSubscriptionInput({ dayOfMonth: 29 })).toMatch(/dayOfMonth/);
    expect(validateSubscriptionInput({ dayOfMonth: 1.5 })).toMatch(/dayOfMonth/);
    expect(validateSubscriptionInput({ dayOfMonth: 28 })).toBeNull();
  });

  it('rejects out-of-range slaTargetPercent', () => {
    expect(validateSubscriptionInput({ slaTargetPercent: 0 })).toMatch(/slaTargetPercent/);
    expect(validateSubscriptionInput({ slaTargetPercent: 100.1 })).toMatch(/slaTargetPercent/);
    expect(validateSubscriptionInput({ slaTargetPercent: 100 })).toBeNull();
  });

  it('rejects unknown schedules and bad operator ids', () => {
    expect(validateSubscriptionInput({ schedule: 'weekly' })).toMatch(/schedule/);
    expect(validateSubscriptionInput({ operatorId: -1 })).toMatch(/operatorId/);
  });
});

describe('operator-reports: monthlyPeriodBounds', () => {
  it('returns the previous calendar month in UTC', () => {
    const { start, end } = monthlyPeriodBounds(new Date('2026-07-15T12:00:00Z'));
    expect(start.toISOString()).toBe('2026-06-01T00:00:00.000Z');
    expect(end.toISOString()).toBe('2026-07-01T00:00:00.000Z');
  });

  it('rolls over year boundaries', () => {
    const { start, end } = monthlyPeriodBounds(new Date('2027-01-03T00:00:00Z'));
    expect(start.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(end.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('operator-reports: isSubscriptionDue', () => {
  const sub = { dayOfMonth: 3, enabled: true };

  it('is due on and after day_of_month, not before', () => {
    expect(isSubscriptionDue(sub, new Date('2026-07-02T23:59:59Z'))).toBe(false);
    expect(isSubscriptionDue(sub, new Date('2026-07-03T00:00:00Z'))).toBe(true);
    expect(isSubscriptionDue(sub, new Date('2026-07-31T00:00:00Z'))).toBe(true);
  });

  it('is never due when disabled', () => {
    expect(isSubscriptionDue({ ...sub, enabled: false }, new Date('2026-07-10T00:00:00Z'))).toBe(false);
  });
});

describe('operator-reports: computeUptimePercent', () => {
  it('computes bucket occupancy as a 2-decimal percentage', () => {
    expect(computeUptimePercent(8639, 8640)).toBe(99.99);
    expect(computeUptimePercent(8640, 8640)).toBe(100);
    expect(computeUptimePercent(0, 8640)).toBe(0);
  });

  it('bounds occupancy and handles degenerate windows', () => {
    expect(computeUptimePercent(9999, 8640)).toBe(100);
    expect(computeUptimePercent(5, 0)).toBeNull();
  });
});

describe('operator-reports: naming helpers', () => {
  it('derives the YYYY-MM period label', () => {
    expect(periodLabel('2026-06-01T00:00:00.000Z')).toBe('2026-06');
  });

  it('builds a filesystem-safe attachment name', () => {
    expect(reportFileName({ operatorName: 'Acme Ops!', periodStart: '2026-06-01T00:00:00.000Z' }))
      .toBe('skynet-operator-report-acme-ops-2026-06.pdf');
    expect(reportFileName({ operatorName: '!!!', periodStart: '2026-06-01T00:00:00.000Z' }))
      .toBe('skynet-operator-report-operator-2026-06.pdf');
  });
});

describe('operator-reports: buildReportLines', () => {
  it('renders a per-masternode section with uptime vs SLA, rewards and alerts', () => {
    const lines = buildReportLines(makeData());
    const text = lines.join('\n');

    expect(text).toContain('Monthly Operator Report');
    expect(text).toContain('Operator:  Acme Ops');
    expect(text).toContain('Masternode: acme-mn-01');
    expect(text).toContain('99.95%  (target 99.9%)  SLA MET');
    expect(text).toContain('1000 XDC over 42 epochs  ($50.00)');
    expect(text).toContain('3 triggered (1 critical)');
    expect(text).toContain('Block Hash Divergence at #90000000');
  });

  it('marks SLA misses and no-data sections', () => {
    const missed = makeSection({ uptimePercent: 98.5, slaMet: false });
    const noData = makeSection({ nodeId: 'node-2', uptimePercent: null, slaMet: null, coinbase: null });
    const text = buildReportLines(makeData({ sections: [missed, noData] })).join('\n');

    expect(text).toContain('98.50%  (target 99.9%)  SLA MISSED');
    expect(text).toContain('no data  (target 99.9%)  SLA NO DATA');
    expect(text).toContain('(none recorded)');
  });

  it('adds fleet totals only for multi-masternode operators', () => {
    expect(buildReportLines(makeData()).join('\n')).not.toContain('Fleet totals');

    const two = makeData({ sections: [makeSection(), makeSection({ nodeId: 'node-2' })] });
    const text = buildReportLines(two).join('\n');
    expect(text).toContain('Fleet totals');
    expect(text).toContain('masternodes: 2');
  });

  it('notes when the operator has no attributed masternodes', () => {
    const empty = makeData({ sections: [] });
    expect(buildReportLines(empty).join('\n')).toContain('No masternodes are attributed');
  });
});

describe('operator-reports: buildOperatorReportPdf', () => {
  it('emits a structurally valid PDF containing the report lines', () => {
    const pdf = buildOperatorReportPdf(makeData());
    const text = pdf.toString('latin1');

    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text).toContain('/Type /Catalog');
    expect(text).toContain('xref');
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(text).toContain('(Masternode: acme-mn-01) Tj');
  });
});

describe('operator-reports: email rendering', () => {
  it('builds a subject naming the operator and period', () => {
    expect(buildReportEmailSubject(makeData())).toBe(
      'XDC SkyNet monthly operator report - Acme Ops - 2026-06',
    );
  });

  it('builds a plain-text body with the digest totals', () => {
    const body = buildReportEmailText(makeData());
    expect(body).toContain('Acme Ops (2026-06)');
    expect(body).toContain('Masternodes: 1');
    expect(body).toContain('1000 XDC over 42 epochs ($50.00)');
    expect(body).toContain('attached as a PDF');
  });
});
