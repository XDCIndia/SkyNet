/**
 * Tests for issue #726 — entity label registry for XDC addresses.
 *
 * Covers lib/entity-labels.ts (registry loading, normalization, filtering,
 * pagination) and the precedence wiring in lib/name-resolver.ts (curated
 * registry labels win over the legacy static known-addresses map).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

import {
  getEntityLabel,
  getEntityLabels,
  getRegistryMeta,
  listEntityLabels,
  clearEntityLabelCache,
} from '@/lib/entity-labels';
import { resolveName, clearNameCache } from '@/lib/name-resolver';

function loadRegistryFile(): { entries: Record<string, { label: string; category: string }> } {
  const raw = fs.readFileSync(path.resolve(process.cwd(), 'config', 'entity-labels.json'), 'utf8');
  return JSON.parse(raw);
}

function loadStaticFile(): { addresses: Record<string, string> } {
  const raw = fs.readFileSync(path.resolve(process.cwd(), 'config', 'known-addresses.json'), 'utf8');
  return JSON.parse(raw);
}

describe('entity label registry (#726)', () => {
  beforeEach(() => {
    clearEntityLabelCache();
    clearNameCache();
  });

  it('loads the registry with version metadata and 50+ seed labels', () => {
    const meta = getRegistryMeta();
    expect(meta.version).toBeTruthy();
    expect(meta.version).not.toBe('unknown');
    expect(meta.count).toBeGreaterThanOrEqual(50);
    expect(Object.keys(meta.categories)).toEqual(
      expect.arrayContaining(['masternode-operator', 'foundation', 'exchange', 'bridge', 'system']),
    );
  });

  it('every registry entry has a valid lowercase address, label, and known category', () => {
    const file = loadRegistryFile();
    const meta = getRegistryMeta();
    for (const [addr, entry] of Object.entries(file.entries)) {
      expect(addr).toMatch(/^0x[0-9a-f]{40}$/);
      expect(entry.label.trim().length).toBeGreaterThan(0);
      expect(meta.categories[entry.category]).toBeDefined();
    }
  });

  it('resolves the null/burn system address', () => {
    const hit = getEntityLabel('0x0000000000000000000000000000000000000000');
    expect(hit).not.toBeNull();
    expect(hit!.category).toBe('system');
    expect(hit!.label).toContain('Burn');
  });

  it('normalizes xdc-prefixed and checksum-cased addresses', () => {
    const lower = '0x0000000000000000000000000000000000000000';
    expect(getEntityLabel('xdc0000000000000000000000000000000000000000')).not.toBeNull();
    expect(getEntityLabel('0X0000000000000000000000000000000000000000'.toLowerCase())).not.toBeNull();
    expect(getEntityLabel(lower.toUpperCase().replace('0X', '0x'))).not.toBeNull();
  });

  it('returns null for invalid or unknown addresses', () => {
    expect(getEntityLabel('not-an-address')).toBeNull();
    expect(getEntityLabel('0x123')).toBeNull();
    expect(getEntityLabel('')).toBeNull();
    expect(getEntityLabel('0x1111111111111111111111111111111111111111')).toBeNull();
  });

  it('batch lookup returns only curated hits keyed by normalized address', () => {
    const file = loadRegistryFile();
    const known = Object.keys(file.entries)[0] as string;
    const map = getEntityLabels([known.toUpperCase().replace('0X', '0x'), '0x1111111111111111111111111111111111111111']);
    expect(map.size).toBe(1);
    expect(map.get(known)?.label).toBe(file.entries[known]!.label);
  });

  it('filters by category', () => {
    const { labels, total } = listEntityLabels({ category: 'masternode-operator' });
    expect(total).toBeGreaterThanOrEqual(50);
    expect(labels.every((l) => l.category === 'masternode-operator')).toBe(true);
  });

  it('supports substring search over label, address, and entity', () => {
    const byLabel = listEntityLabels({ q: 'burn' });
    expect(byLabel.total).toBeGreaterThanOrEqual(1);
    expect(byLabel.labels.some((l) => l.address === '0x0000000000000000000000000000000000000000')).toBe(true);

    const file = loadRegistryFile();
    const known = Object.keys(file.entries).find((a) => a !== '0x0000000000000000000000000000000000000000')!;
    const byAddress = listEntityLabels({ q: known.slice(2, 12) });
    expect(byAddress.labels.some((l) => l.address === known)).toBe(true);
  });

  it('paginates with limit and offset', () => {
    const page1 = listEntityLabels({ limit: 10, offset: 0 });
    const page2 = listEntityLabels({ limit: 10, offset: 10 });
    expect(page1.labels).toHaveLength(10);
    expect(page2.labels.length).toBeGreaterThan(0);
    expect(page1.total).toBe(page2.total);
    expect(page1.labels[0]!.address).not.toBe(page2.labels[0]!.address);
  });
});

describe('name-resolver precedence (#726)', () => {
  beforeEach(() => {
    clearEntityLabelCache();
    clearNameCache();
  });

  it('curated registry label wins over the legacy static map', async () => {
    const registry = loadRegistryFile();
    const staticMap = loadStaticFile();
    const overlapping = Object.keys(registry.entries).find((a) => staticMap.addresses[a]);
    expect(overlapping).toBeDefined();

    const resolved = await resolveName(overlapping!);
    expect(resolved.source).toBe('registry');
    expect(resolved.name).toBe(registry.entries[overlapping!]!.label);
  });

  it('falls back to the static map for addresses not in the registry', async () => {
    const registry = loadRegistryFile();
    const staticMap = loadStaticFile();
    const staticOnly = Object.keys(staticMap.addresses).find((a) => !registry.entries[a]);
    expect(staticOnly).toBeDefined();

    const resolved = await resolveName(staticOnly!);
    expect(resolved.source).toBe('static');
    expect(resolved.name).toBe(staticMap.addresses[staticOnly!]);
  });

  it('returns null name for unknown addresses', async () => {
    const resolved = await resolveName('0x1111111111111111111111111111111111111111');
    expect(resolved.name).toBeNull();
    expect(resolved.source).toBeNull();
  });
});
