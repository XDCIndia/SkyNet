/**
 * Unit tests for the Sparkline SVG gradient id helper (#405). Moved to
 * lib/v2-helpers.ts because Next.js forbids non-page exports from app router
 * page files. The page is a client component and there is no DOM renderer in
 * this suite, so only the pure helper is exercised here. React's useId()
 * supplies the per-instance unique part at render time.
 */
import { describe, it, expect } from 'vitest';
import { sparklineGradientId } from '@/lib/v2-helpers';

describe('v2 Sparkline sparklineGradientId (#405)', () => {
  it('produces distinct ids for distinct series instance ids', () => {
    const a = sparklineGradientId('#30D158', ':r0:');
    const b = sparklineGradientId('#30D158', ':r1:');
    expect(a).not.toBe(b);
  });

  it('does not depend on data length or min/max values', () => {
    // Two datasets with the same color/length/min/max still get unique ids
    // because the per-instance unique id is part of the gradient id.
    expect(sparklineGradientId('#0AD4FF', 'a')).not.toBe(sparklineGradientId('#0AD4FF', 'b'));
  });

  it('strips non-alphanumeric characters from color and instance id', () => {
    const id = sparklineGradientId('#30D158', ':r0:');
    expect(id).toBe('sp30D158r0');
    expect(id).toMatch(/^[a-z0-9]+$/i);
  });

  it('is deterministic for the same inputs (no Math.random)', () => {
    expect(sparklineGradientId('#FF9F0A', 'x1')).toBe(sparklineGradientId('#FF9F0A', 'x1'));
  });
});
