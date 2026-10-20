import { describe, it, expect } from 'vitest';
import {
  escapeKindForChannel,
  renderTemplate,
  TEMPLATE_MAX_LENGTH,
  validateTemplate,
} from '@/lib/alert-template';

describe('alert templates (#1166)', () => {
  it('rejects unknown placeholders and over-long bodies, accepts the listed set', () => {
    expect(validateTemplate('{severity} {node}: {value}/{threshold} {runbook_url} {dashboard_url}')).toBeNull();
    expect(validateTemplate('hello {nope}')).toContain('{nope}');
    expect(validateTemplate('x'.repeat(TEMPLATE_MAX_LENGTH + 1))).toContain('2000');
    expect(validateTemplate(42)).not.toBeNull();
  });

  it('substitutes only listed placeholders; no eval, no re-expansion', () => {
    const out = renderTemplate('{node} {${process.env.X}} {unknown} ${1+1}', { node: '{severity}' }, 'plain');
    expect(out).toBe('{severity} {${process.env.X}} {unknown} ${1+1}');
  });

  it('missing values render empty', () => {
    expect(renderTemplate('[{value}]', {}, 'plain')).toBe('[]');
  });

  it('escapes values per channel', () => {
    const vars = { node: '<b>&"x"</b>' };
    expect(renderTemplate('{node}', vars, 'html')).toBe('&lt;b&gt;&amp;"x"&lt;/b&gt;');
    expect(renderTemplate('{node}', vars, 'slack')).toBe('&lt;b&gt;&amp;"x"&lt;/b&gt;');
    expect(renderTemplate('{node}', { node: '@everyone hi' }, 'discord')).toBe('@​everyone hi');
    expect(renderTemplate('{node}', { node: 'a"b\nc' }, 'json')).toBe('a\\"b\\nc');
    // The operator's own markup in the template is left alone.
    expect(renderTemplate('<b>{node}</b>', { node: 'n' }, 'html')).toBe('<b>n</b>');
  });

  it('maps channel types to escaping kinds', () => {
    expect(escapeKindForChannel('telegram')).toBe('html');
    expect(escapeKindForChannel('email')).toBe('html');
    expect(escapeKindForChannel('slack')).toBe('slack');
    expect(escapeKindForChannel('discord')).toBe('discord');
    expect(escapeKindForChannel('webhook')).toBe('json');
    expect(escapeKindForChannel('pagerduty')).toBe('plain');
  });
});
