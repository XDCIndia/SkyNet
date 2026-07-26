/**
 * Unit tests for the pure helpers in components/stats/RecentBlocks.tsx
 * (RT-UI-1). The component itself is rendered on the WS-driven /stats page;
 * only the age formatting is exercised here (no DOM renderer in this suite).
 */
import { describe, it, expect } from 'vitest';
import { formatAge } from '@/components/stats/RecentBlocks';

describe('RecentBlocks formatAge', () => {
  it('renders bare seconds under a minute', () => {
    expect(formatAge(0)).toBe('0s');
    expect(formatAge(2.9)).toBe('2s');
    expect(formatAge(59)).toBe('59s');
  });

  it('renders minutes + seconds under an hour', () => {
    expect(formatAge(60)).toBe('1m 0s');
    expect(formatAge(125)).toBe('2m 5s');
    expect(formatAge(3599)).toBe('59m 59s');
  });

  it('renders hours + minutes beyond an hour', () => {
    expect(formatAge(3600)).toBe('1h 0m');
    expect(formatAge(3661)).toBe('1h 1m');
  });

  it('clamps negative ages (clock skew) at 0s', () => {
    expect(formatAge(-5)).toBe('0s');
  });
});
