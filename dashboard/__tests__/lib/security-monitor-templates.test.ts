/**
 * Unit tests for lib/security-monitor-templates.ts (#687)
 *
 * Covers template library integrity invariants and template instantiation:
 * defaults, validated overrides, and fail-closed rejection of unknown ids
 * and out-of-bounds overrides.
 */

import { describe, it, expect } from 'vitest';
import {
  SECURITY_MONITOR_TEMPLATES,
  getMonitorTemplate,
  instantiateMonitorTemplate,
  validateMonitorTemplateLibrary,
} from '@/lib/security-monitor-templates';

describe('template library integrity', () => {
  it('passes the library-wide invariants', () => {
    const { valid, errors } = validateMonitorTemplateLibrary();
    expect(errors).toEqual([]);
    expect(valid).toBe(true);
  });

  it('ships at least one template per category', () => {
    const categories = new Set(SECURITY_MONITOR_TEMPLATES.map((t) => t.category));
    for (const category of ['availability', 'security', 'consensus', 'performance']) {
      expect(categories.has(category as never), category).toBe(true);
    }
  });

  it('lookup by id round-trips', () => {
    for (const t of SECURITY_MONITOR_TEMPLATES) {
      expect(getMonitorTemplate(t.id)).toBe(t);
    }
    expect(getMonitorTemplate('does-not-exist')).toBeNull();
  });
});

describe('instantiateMonitorTemplate', () => {
  it('produces the alert-rule payload with template defaults', () => {
    const result = instantiateMonitorTemplate('disk-usage-warning');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toMatchObject({
      name: 'Disk usage high',
      conditionType: 'disk_usage',
      thresholdValue: 85,
      durationMinutes: 30,
      severity: 'warning',
      isActive: true,
      restoreThresholdValue: 80,
    });
    expect(result.payload.description.length).toBeGreaterThan(0);
  });

  it('applies valid overrides', () => {
    const result = instantiateMonitorTemplate('low-peer-count', {
      name: 'Custom peer monitor',
      thresholdValue: 10,
      durationMinutes: 5,
      severity: 'critical',
      nodeId: '11111111-2222-3333-4444-555555555555',
      isActive: false,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toMatchObject({
      name: 'Custom peer monitor',
      thresholdValue: 10,
      durationMinutes: 5,
      severity: 'critical',
      nodeId: '11111111-2222-3333-4444-555555555555',
      isActive: false,
    });
  });

  it('rejects unknown template ids', () => {
    const result = instantiateMonitorTemplate('nope');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('unknown template');
  });

  it('rejects thresholds outside the template bounds', () => {
    const tooLow = instantiateMonitorTemplate('disk-usage-warning', { thresholdValue: 10 });
    expect(tooLow.ok).toBe(false);
    const tooHigh = instantiateMonitorTemplate('disk-usage-warning', { thresholdValue: 100 });
    expect(tooHigh.ok).toBe(false);
    const nan = instantiateMonitorTemplate('disk-usage-warning', { thresholdValue: NaN });
    expect(nan.ok).toBe(false);
  });

  it('rejects invalid durations', () => {
    expect(instantiateMonitorTemplate('node-offline-critical', { durationMinutes: 0 }).ok).toBe(false);
    expect(instantiateMonitorTemplate('node-offline-critical', { durationMinutes: 1441 }).ok).toBe(false);
    expect(instantiateMonitorTemplate('node-offline-critical', { durationMinutes: 2.5 }).ok).toBe(false);
  });

  it('rejects empty/oversized names and invalid severities', () => {
    expect(instantiateMonitorTemplate('node-offline-critical', { name: '   ' }).ok).toBe(false);
    expect(instantiateMonitorTemplate('node-offline-critical', { name: 'x'.repeat(101) }).ok).toBe(false);
    expect(
      instantiateMonitorTemplate('node-offline-critical', { severity: 'page-me' as never }).ok,
    ).toBe(false);
  });

  it('includes hysteresis fields only when the template defines them', () => {
    const withHysteresis = instantiateMonitorTemplate('sync-behind-warning');
    expect(withHysteresis.ok && withHysteresis.payload.restoreThresholdValue).toBe(10);

    const without = instantiateMonitorTemplate('node-offline-critical');
    expect(without.ok && 'restoreThresholdValue' in without.payload).toBe(false);
  });
});
