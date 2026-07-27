import { describe, it, expect, vi, afterEach } from 'vitest';
import { timeAgo, clientColor, statusColor, resourceColor, severityColor } from '@/lib/v2-helpers';

describe('v2-helpers (#396)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('timeAgo', () => {
    it('formats seconds, minutes, hours, and days', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
      expect(timeAgo('2026-01-01T11:59:30Z')).toBe('30s ago');
      expect(timeAgo('2026-01-01T11:45:00Z')).toBe('15m ago');
      expect(timeAgo('2026-01-01T09:00:00Z')).toBe('3h ago');
      expect(timeAgo('2025-12-30T12:00:00Z')).toBe('2d ago');
    });
  });

  describe('clientColor', () => {
    it('maps known clients to their colors', () => {
      expect(clientColor('Geth')).toBe('#0A84FF');
      expect(clientColor('erigon')).toBe('#FF9F0A');
      expect(clientColor('Nethermind')).toBe('#BF5AF2');
      expect(clientColor('reth')).toBe('#30D158');
    });

    it('falls back for unknown or empty clients', () => {
      expect(clientColor('besu')).toBe('rgba(255,255,255,0.4)');
      expect(clientColor('')).toBe('rgba(255,255,255,0.4)');
    });
  });

  describe('statusColor', () => {
    it('maps statuses to their colors', () => {
      expect(statusColor('healthy')).toBe('#30D158');
      expect(statusColor('syncing')).toBe('#0AD4FF');
      expect(statusColor('degraded')).toBe('#FF9F0A');
    });

    it('falls back to red for unknown statuses', () => {
      expect(statusColor('offline')).toBe('#FF453A');
      expect(statusColor('anything-else')).toBe('#FF453A');
    });
  });

  describe('resourceColor', () => {
    it('maps utilization thresholds to colors', () => {
      expect(resourceColor(10)).toBe('#30D158');
      expect(resourceColor(49.9)).toBe('#30D158');
      expect(resourceColor(50)).toBe('#FF9F0A');
      expect(resourceColor(79.9)).toBe('#FF9F0A');
      expect(resourceColor(80)).toBe('#FF453A');
      expect(resourceColor(100)).toBe('#FF453A');
    });
  });

  describe('severityColor', () => {
    it('maps known severities to their colors', () => {
      expect(severityColor('critical')).toBe('#FF453A');
      expect(severityColor('high')).toBe('#FF6B35');
      expect(severityColor('medium')).toBe('#FF9F0A');
      expect(severityColor('warning')).toBe('#FF9F0A');
      expect(severityColor('low')).toBe('#30D158');
    });

    it('falls back to blue for unknown severities', () => {
      expect(severityColor('info')).toBe('#0A84FF');
      expect(severityColor('')).toBe('#0A84FF');
    });
  });
});
