import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { en } from '@/lib/i18n/messages/en';
import { hi } from '@/lib/i18n/messages/hi';
import { resolveLocale, translate, LOCALES } from '@/lib/i18n';
import { formatNumber } from '@/lib/formatters';

describe('i18n (#1137)', () => {
  it('every English key exists in Hindi and vice versa, with a non-empty value', () => {
    expect(Object.keys(hi).sort()).toEqual(Object.keys(en).sort());
    for (const [k, v] of Object.entries(hi)) expect(v.trim(), k).not.toBe('');
  });

  it('keeps {placeholders} identical across locales', () => {
    const ph = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join(',');
    for (const k of Object.keys(en) as (keyof typeof en)[]) expect(ph(hi[k]), k).toBe(ph(en[k]));
  });

  it('has a nav key for every Sidebar item and group', () => {
    const src = readFileSync(join(__dirname, '../../components/Sidebar.tsx'), 'utf8');
    const ids = [...src.matchAll(/\{ id: '([\w-]+)',\s+label:/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(30);
    for (const id of ids) expect(`nav.${id}` in en, id).toBe(true);
    for (const g of ['monitor', 'respond', 'analyze', 'operate', 'public']) {
      expect(`nav.group.${g}` in en).toBe(true);
    }
  });

  it('resolves locale: cookie, then Accept-Language, then en', () => {
    expect(resolveLocale('hi', 'en-US')).toBe('hi');
    expect(resolveLocale(undefined, 'fr-FR,hi-IN;q=0.8,en;q=0.5')).toBe('hi');
    expect(resolveLocale('xx', 'de')).toBe('en');
    expect(resolveLocale(null, null)).toBe('en');
  });

  it('translates, interpolates and falls back to English then key', () => {
    expect(translate('hi', 'sidebar.nodeCount', { count: 5 })).toBe('5 नोड');
    expect(translate('en', 'sidebar.block', { block: '1.2M' })).toBe('Block #1.2M');
    expect(translate('hi', 'no.such.key', undefined, 'Fallback')).toBe('Fallback');
    expect(translate('hi', 'no.such.key')).toBe('no.such.key');
  });

  it('formatNumber honours the locale and defaults to en-US', () => {
    expect(formatNumber(1234567)).toBe('1,234,567');
    expect(formatNumber(1234567, LOCALES.hi.intl)).toBe((1234567).toLocaleString('hi-IN', { maximumFractionDigits: 0 }));
  });
});
