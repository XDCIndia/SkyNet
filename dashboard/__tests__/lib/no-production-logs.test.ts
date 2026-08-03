/**
 * Static regression test for #380: production console logging in client
 * components must not leak into the dashboard bundle.
 *
 * It reads the files explicitly listed in the issue (and every v2 page) and
 * fails if any line contains an un-commented console.log/warn/error/info/debug
 * call.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '../..');

function collectTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const relative = path.relative(ROOT, full);
    if (entry.isDirectory()) {
      collectTsFiles(full, out);
    } else if (entry.isFile() && (relative.endsWith('.ts') || relative.endsWith('.tsx'))) {
      out.push(relative);
    }
  }
  return out;
}

const files = [
  'components/ServiceWorkerRegistration.tsx',
  'lib/hooks/useWebSocket.ts',
  'app/page.tsx',
  ...collectTsFiles(path.join(ROOT, 'app/v2')),
];

const consoleCall = /\bconsole\.(log|warn|error|info|debug)\s*\(/;

describe('no production console logging (#380)', () => {
  it.each(files)('%s contains no console calls', (relativePath) => {
    const fullPath = path.join(ROOT, relativePath);
    const content = fs.readFileSync(fullPath, 'utf-8');
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      // #970: noUncheckedIndexedAccess types lines[i] as `string | undefined`
      // even though the loop bound guarantees it exists here.
      const line = lines[i] ?? '';
      const trimmed = line.trim();
      // Allow commented-out examples and documentation that mention console.
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      expect(line, `line ${i + 1} in ${relativePath}`).not.toMatch(consoleCall);
    }
  });
});
