/**
 * Regression tests for issue #408 — epoch-status route exports non-route
 * monitoring function.
 *
 * `monitorEpochBoundaries` must not be exported from the route file, and the
 * unused `queryWithResilience` import must be removed. These checks are
 * source-level because the route imports a pg Pool and is exercised separately
 * via integration tests.
 */

import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROUTE_PATH = path.resolve(
  __dirname,
  '../../../../app/api/v1/consensus/epoch-status/route.ts'
);

describe('epoch-status route (#408)', () => {
  it('exists as the route source file', () => {
    expect(fs.existsSync(ROUTE_PATH)).toBe(true);
  });

  it('does not export monitorEpochBoundaries', () => {
    const source = fs.readFileSync(ROUTE_PATH, 'utf8');
    expect(source).not.toContain('monitorEpochBoundaries');
  });

  it('does not import the unused queryWithResilience helper', () => {
    const source = fs.readFileSync(ROUTE_PATH, 'utf8');
    expect(source).not.toContain('queryWithResilience');
  });

  it('only exports Next.js route symbols', () => {
    const source = fs.readFileSync(ROUTE_PATH, 'utf8');
    const exportMatches = source.match(/^export\s+(?:const|async function|function)\s+(\w+)/gm) || [];
    const exportedNames = exportMatches.map((m) =>
      m.replace(/^export\s+(?:const|async function|function)\s+/, '').trim()
    );
    expect(exportedNames).toEqual(expect.arrayContaining(['GET', 'dynamic']));
    expect(exportedNames).not.toContain('monitorEpochBoundaries');
  });
});
