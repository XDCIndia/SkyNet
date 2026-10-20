#!/usr/bin/env node
/**
 * #1139: generate public/llms.txt, an index of docs/*.md and the OpenAPI spec.
 * No network access. Deterministic output (sorted by file name).
 *
 *   node scripts/gen-llms-txt.mjs          # write public/llms.txt
 *   node scripts/gen-llms-txt.mjs --check  # exit 1 when llms.txt is stale
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_BLOB = 'https://github.com/XDCIndia/SkyNet/blob/main';

function titleOf(file) {
  const m = readFileSync(file, 'utf8').match(/^#\s+(.+)$/m);
  return m ? m[1].trim() : null;
}

export function buildLlmsTxt(docsDir) {
  const files = readdirSync(docsDir).filter((f) => f.endsWith('.md')).sort();
  const lines = [
    '# SkyNet',
    '',
    '> XDC Network fleet monitoring: node health, XDPoS v2 consensus, masternodes and alerts. Start with the glossary for XDPoS v2 terms.',
    '',
    '## API',
    '',
    `- [OpenAPI spec](${REPO_BLOB}/dashboard/openapi.yaml): all /api/v1 routes`,
    '',
    '## Docs',
    '',
    ...files.map((f) => `- [${titleOf(join(docsDir, f)) ?? f}](${REPO_BLOB}/docs/${f})`),
    '',
  ];
  return lines.join('\n');
}

const here = fileURLToPath(new URL('.', import.meta.url));
const docsDir = join(here, '../../docs');
const out = join(here, '../public/llms.txt');

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const next = buildLlmsTxt(docsDir);
  if (process.argv.includes('--check')) {
    if (!existsSync(out) || readFileSync(out, 'utf8') !== next) {
      console.error('public/llms.txt is stale: run `node scripts/gen-llms-txt.mjs` and commit.');
      process.exit(1);
    }
    console.log('llms.txt OK');
  } else {
    writeFileSync(out, next);
    console.log(`wrote ${out}`);
  }
}
