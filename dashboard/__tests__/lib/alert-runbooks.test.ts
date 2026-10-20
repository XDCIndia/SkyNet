import { describe, it, expect, afterEach } from 'vitest';
import { defaultRunbookUrl, isHttpUrl, resolveRunbookUrl } from '@/lib/alert-runbooks';
import { buildAlertDeepLink, getPublicBaseUrl } from '@/lib/app-url';

describe('runbook URLs (#1172)', () => {
  afterEach(() => {
    delete process.env.ALERT_RUNBOOK_DOCS_URL;
    delete process.env.DASHBOARD_URL;
    delete process.env.NEXT_PUBLIC_APP_URL;
  });

  it('http(s) only', () => {
    expect(isHttpUrl('https://a.example/x')).toBe(true);
    expect(isHttpUrl('http://a.example/x')).toBe(true);
    expect(isHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpUrl('ftp://a.example')).toBe(false);
    expect(isHttpUrl('')).toBe(false);
    expect(isHttpUrl(null)).toBe(false);
  });

  it('defaults per condition type; unknown types have none', () => {
    expect(defaultRunbookUrl('disk_usage')).toMatch(/INCIDENT-RUNBOOK\.md#5-disk-full$/);
    expect(defaultRunbookUrl('contract_event')).toBeUndefined();
    expect(defaultRunbookUrl(undefined)).toBeUndefined();
  });

  it('a rule value overrides the default; an invalid rule value falls back to it', () => {
    expect(resolveRunbookUrl('https://wiki.example/disk', 'disk_usage')).toBe('https://wiki.example/disk');
    expect(resolveRunbookUrl('ftp://nope', 'disk_usage')).toBe(defaultRunbookUrl('disk_usage'));
    expect(resolveRunbookUrl(null, 'contract_event')).toBeUndefined();
  });

  it('docs base is overridable', () => {
    process.env.ALERT_RUNBOOK_DOCS_URL = 'https://wiki.example/runbook';
    expect(defaultRunbookUrl('peer_count')).toBe('https://wiki.example/runbook#2-peer-loss');
  });

  it('dashboard link is omitted without a public base URL and never uses a hard-coded host', () => {
    expect(getPublicBaseUrl()).toBeNull();
    expect(buildAlertDeepLink('n1')).toBeNull();
    process.env.NEXT_PUBLIC_APP_URL = 'https://sky.example.com/';
    expect(buildAlertDeepLink('n 1')).toBe('https://sky.example.com/nodes/n%201');
    expect(buildAlertDeepLink(null)).toBe('https://sky.example.com/alerts');
    process.env.DASHBOARD_URL = 'javascript:alert(1)';
    expect(getPublicBaseUrl()).toBeNull();
  });
});
