/**
 * Unit tests for Node Detail page structure (Issues #80, #99).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import NodeDetailPage from '@/app/nodes/[id]/page';

const source = readFileSync(join(__dirname, '../../../../app/nodes/[id]/page.tsx'), 'utf8');

describe('NodeDetailPage', () => {
  it('exports a default client component', () => {
    expect(NodeDetailPage).toBeDefined();
    expect(typeof NodeDetailPage).toBe('function');
  });

  it('declares pill-style tab identifiers (#80/#99)', () => {
    expect(source).toContain("'overview'");
    expect(source).toContain("'storage'");
    expect(source).toContain("'peers'");
    expect(source).toContain("'consensus'");
    expect(source).toContain("'logs'");
    expect(source).toContain("'security'");
  });

  it('includes a terminal-style panel header (#80)', () => {
    expect(source).toContain('TerminalHeader');
    expect(source).toContain('terminal-red');
    expect(source).toContain('terminal-yellow');
    expect(source).toContain('terminal-green');
  });
});
