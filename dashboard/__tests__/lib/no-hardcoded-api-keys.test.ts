/**
 * Regression test for issue #377 — hardcoded API keys in the client bundle.
 *
 * `app/**` and `components/**` are shipped to the browser, so no API
 * credential (or NEXT_PUBLIC_ env that inlines one at build time) may appear
 * in them. Client-side writes authenticate via `fetchWithAdminAuth`, which
 * injects the operator-provided admin token from sessionStorage instead.
 */

import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const DASHBOARD_ROOT = path.resolve(__dirname, '..', '..');
const SCAN_DIRS = ['app', 'components'];
const SOURCE_EXT = /\.(ts|tsx|js|jsx)$/;

// Patterns that would leak a credential into the browser bundle.
const FORBIDDEN: Array<{ name: string; re: RegExp }> = [
  { name: 'hardcoded SkyNet API key', re: /xdc-netown-key-[a-z0-9-]+/i },
  { name: 'NEXT_PUBLIC_API_KEY (inlines a secret into the bundle)', re: /NEXT_PUBLIC_API_KEY/ },
];

function collectSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSources(full));
    } else if (SOURCE_EXT.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('client bundle contains no hardcoded API keys (#377)', () => {
  const files = SCAN_DIRS.flatMap((d) =>
    collectSources(path.join(DASHBOARD_ROOT, d))
  );

  it('scans a non-trivial set of client sources', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  for (const { name, re } of FORBIDDEN) {
    it(`no ${name} in app/ or components/`, () => {
      const offenders = files.filter((f) => re.test(fs.readFileSync(f, 'utf8')));
      expect(
        offenders.map((f) => path.relative(DASHBOARD_ROOT, f))
      ).toEqual([]);
    });
  }
});
