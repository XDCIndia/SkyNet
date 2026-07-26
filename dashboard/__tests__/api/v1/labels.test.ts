/**
 * Tests for issue #726 — Label API routes.
 *
 *   GET /api/v1/labels            — list curated labels (filter/search/paginate)
 *   GET /api/v1/labels/[address]  — single-address lookup
 *
 * Both endpoints are public (read-only curation data) and backed by
 * config/entity-labels.json, so no DB mocking is needed.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

import { GET as listLabels } from '@/app/api/v1/labels/route';
import { GET as getLabel } from '@/app/api/v1/labels/[address]/route';
import { createMockRequest } from '@/lib/test-utils';

function loadRegistryFile(): { entries: Record<string, { label: string; category: string }> } {
  const raw = fs.readFileSync(path.resolve(process.cwd(), 'config', 'entity-labels.json'), 'utf8');
  return JSON.parse(raw);
}

describe('GET /api/v1/labels (#726)', () => {
  it('lists labels with registry version metadata', async () => {
    const res = await listLabels(createMockRequest('GET', 'http://localhost/api/v1/labels'));
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.version).toBeTruthy();
    expect(data.total).toBeGreaterThanOrEqual(50);
    expect(Array.isArray(data.labels)).toBe(true);
    expect(data.labels[0]).toHaveProperty('address');
    expect(data.labels[0]).toHaveProperty('label');
    expect(data.labels[0]).toHaveProperty('category');
    expect(data.categories['masternode-operator']).toBeDefined();
  });

  it('filters by category', async () => {
    const res = await listLabels(
      createMockRequest('GET', 'http://localhost/api/v1/labels?category=system'),
    );
    const data = await res.json();
    expect(data.total).toBeGreaterThanOrEqual(1);
    expect(data.labels.every((l: any) => l.category === 'system')).toBe(true);
  });

  it('searches by substring', async () => {
    const res = await listLabels(createMockRequest('GET', 'http://localhost/api/v1/labels?q=burn'));
    const data = await res.json();
    expect(data.labels.some((l: any) => l.address === '0x0000000000000000000000000000000000000000')).toBe(true);
  });

  it('paginates', async () => {
    const res = await listLabels(
      createMockRequest('GET', 'http://localhost/api/v1/labels?limit=5&offset=5'),
    );
    const data = await res.json();
    expect(data.labels).toHaveLength(5);
    expect(data.limit).toBe(5);
    expect(data.offset).toBe(5);
  });
});

describe('GET /api/v1/labels/[address] (#726)', () => {
  it('returns the curated label for a known address', async () => {
    const file = loadRegistryFile();
    const known = Object.keys(file.entries)[0] as string;

    const res = await getLabel(createMockRequest('GET', `http://localhost/api/v1/labels/${known}`), {
      params: Promise.resolve({ address: known }),
    });
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.label.address).toBe(known);
    expect(data.label.label).toBe(file.entries[known]!.label);
  });

  it('accepts xdc-prefixed and checksum-cased input', async () => {
    const xdc = 'xdc' + '0000000000000000000000000000000000000000';
    const res = await getLabel(createMockRequest('GET', `http://localhost/api/v1/labels/${xdc}`), {
      params: Promise.resolve({ address: xdc }),
    });
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data.label.category).toBe('system');
  });

  it('returns label: null for a valid but uncurated address', async () => {
    const addr = '0x1111111111111111111111111111111111111111';
    const res = await getLabel(createMockRequest('GET', `http://localhost/api/v1/labels/${addr}`), {
      params: Promise.resolve({ address: addr }),
    });
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.label).toBeNull();
  });

  it('rejects malformed addresses with 400', async () => {
    const res = await getLabel(createMockRequest('GET', 'http://localhost/api/v1/labels/nope'), {
      params: Promise.resolve({ address: 'nope' }),
    });
    expect(res.status).toBe(400);

    const data = await res.json();
    expect(data.success).toBe(false);
  });
});
