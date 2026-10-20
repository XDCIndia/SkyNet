import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

// Migrations 240, 256 and 260 each rewrote alert_rules_condition_type_check
// with a different subset of types, silently dropping the others (fixed by
// 279). Guard: the newest migration that sets the constraint must allow every
// type in AlertConditionType.
const root = join(__dirname, '../..');

function codeConditionTypes(): string[] {
  const src = readFileSync(join(root, 'lib/alert-engine.ts'), 'utf8');
  const m = src.match(/export type AlertConditionType =([\s\S]*?);/);
  expect(m, 'AlertConditionType union not found').toBeTruthy();
  return [...(m?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((x) => x[1]!);
}

function latestConstraintTypes(): { file: string; types: Set<string> } {
  const dir = join(root, 'migrations');
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.up.sql'))
    .filter((f) => /ADD CONSTRAINT alert_rules_condition_type_check/.test(readFileSync(join(dir, f), 'utf8')))
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  const file = files[files.length - 1]!;
  const sql = readFileSync(join(dir, file), 'utf8');
  const add = sql.slice(sql.lastIndexOf('ADD CONSTRAINT alert_rules_condition_type_check'));
  return { file, types: new Set([...add.matchAll(/'([a-z_]+)'/g)].map((x) => x[1]!)) };
}

describe('alert_rules condition_type CHECK covers every AlertConditionType', () => {
  it('latest constraint migration allows all code types', () => {
    const { file, types } = latestConstraintTypes();
    const missing = codeConditionTypes().filter((t) => !types.has(t));
    expect(missing, `missing from ${file}`).toEqual([]);
  });
});
