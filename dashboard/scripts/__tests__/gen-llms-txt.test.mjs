import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLlmsTxt } from '../gen-llms-txt.mjs';

const real = new URL('../../../docs', import.meta.url).pathname;

test('lists every docs file exactly once, sorted, with titles', () => {
  const d = mkdtempSync(join(tmpdir(), 'llms-'));
  writeFileSync(join(d, 'B.md'), '# Bee\n');
  writeFileSync(join(d, 'A.md'), 'no heading\n');
  writeFileSync(join(d, 'skip.txt'), 'x');
  const out = buildLlmsTxt(d);
  assert.ok(out.indexOf('[A.md]') < out.indexOf('[Bee]'));
  assert.equal(out.match(/docs\/A\.md/g).length, 1);
  assert.equal(out.match(/docs\/B\.md/g).length, 1);
  assert.ok(!out.includes('skip.txt'));
});

test('links the OpenAPI spec, is deterministic, lists the glossary', () => {
  const out = buildLlmsTxt(real);
  assert.match(out, /dashboard\/openapi\.yaml/);
  assert.equal(out, buildLlmsTxt(real));
  assert.match(out, /docs\/GLOSSARY\.md/);
});
