import { describe, it, expect } from 'vitest';
import path from 'path';

// Regression guard for #393: with multiple lockfiles on a machine, Next.js
// can infer the wrong workspace root. next.config.mjs must pin
// outputFileTracingRoot to the dashboard directory.

describe('next.config.mjs — workspace root pinning (#393)', () => {
  it('sets outputFileTracingRoot to the dashboard directory', async () => {
    const config = (await import('../next.config.mjs')).default;
    const dashboardDir = path.resolve(__dirname, '..');
    expect(config.outputFileTracingRoot).toBe(dashboardDir);
  });
});
