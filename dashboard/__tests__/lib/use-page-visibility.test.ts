import { describe, it, expect } from 'vitest';
import { usePageVisibility } from '@/lib/hooks/usePageVisibility';

describe('usePageVisibility', () => {
  it('exports a hook function', () => {
    expect(typeof usePageVisibility).toBe('function');
  });
});
