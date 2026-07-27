import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';

const ROOT = process.cwd();

describe('CI performance budget configuration (#142)', () => {
  it('has a size-limit entry in package.json', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect(pkg['size-limit']).toBeDefined();
    expect(Array.isArray(pkg['size-limit'])).toBe(true);
    expect(pkg['size-limit'].length).toBeGreaterThan(0);
    expect(pkg['size-limit'][0].path).toBeDefined();
    expect(pkg['size-limit'][0].limit).toBeDefined();
  });

  it('has @next/bundle-analyzer and size-limit devDependencies', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.devDependencies).toHaveProperty('@next/bundle-analyzer');
    expect(pkg.devDependencies).toHaveProperty('size-limit');
    expect(pkg.devDependencies).toHaveProperty('@size-limit/file');
  });

  it('has a lighthouse budget file', () => {
    const budgetPath = join(ROOT, 'lighthouse-budget.json');
    expect(existsSync(budgetPath)).toBe(true);
    const budget = JSON.parse(readFileSync(budgetPath, 'utf8'));
    expect(Array.isArray(budget)).toBe(true);
  });

  it('has a lighthouserc.json with budget assertions', () => {
    const rc = JSON.parse(readFileSync(join(ROOT, 'lighthouserc.json'), 'utf8'));
    expect(rc.ci.assert.budgets).toBeDefined();
    expect(rc.ci.assert.budgets.resourceSizes).toBeDefined();
    expect(rc.ci.assert.budgets.resourceSizes.length).toBeGreaterThan(0);
  });

  it('next.config conditionally enables bundle analyzer via ANALYZE env', () => {
    const configSource = readFileSync(join(ROOT, 'next.config.mjs'), 'utf8');
    expect(configSource).toContain('@next/bundle-analyzer');
    expect(configSource).toContain("process.env.ANALYZE === 'true'");
  });
});
