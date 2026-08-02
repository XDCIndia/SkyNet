import { describe, it, expect } from 'vitest';
import { escapeTelegramHtml } from '@/lib/telegram-html';

describe('escapeTelegramHtml (#977)', () => {
  it('escapes &, < and > per Telegram HTML parse-mode rules', () => {
    expect(escapeTelegramHtml('<script>alert(1)</script>')).toBe(
      '&lt;script&gt;alert(1)&lt;/script&gt;'
    );
    expect(escapeTelegramHtml('Tom & Jerry')).toBe('Tom &amp; Jerry');
    expect(escapeTelegramHtml('a < b > c & d')).toBe('a &lt; b &gt; c &amp; d');
  });

  it('escapes & before < and > so entities are not double-escaped', () => {
    expect(escapeTelegramHtml('&lt;already-escaped&gt;')).toBe(
      '&amp;lt;already-escaped&amp;gt;'
    );
  });

  it('stringifies null and undefined safely to an empty string', () => {
    expect(escapeTelegramHtml(null)).toBe('');
    expect(escapeTelegramHtml(undefined)).toBe('');
  });

  it('stringifies non-string values', () => {
    expect(escapeTelegramHtml(42)).toBe('42');
    expect(escapeTelegramHtml(true)).toBe('true');
  });

  it('leaves plain text untouched', () => {
    expect(escapeTelegramHtml('xdc-prod-node-1')).toBe('xdc-prod-node-1');
  });

  it('does not let an alert title containing <script> or & produce unescaped markup', () => {
    const title = 'Sync stalled <script>alert(document.cookie)</script> & disk full';
    const escaped = escapeTelegramHtml(title);
    expect(escaped).not.toContain('<script>');
    expect(escaped).not.toContain(' & ');
    expect(escaped).toBe(
      'Sync stalled &lt;script&gt;alert(document.cookie)&lt;/script&gt; &amp; disk full'
    );
  });
});
