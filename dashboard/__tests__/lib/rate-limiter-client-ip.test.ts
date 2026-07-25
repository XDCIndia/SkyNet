import { describe, it, expect } from 'vitest';
import { getClientIP } from '@/lib/rate-limiter';

function req(headers: Record<string, string>): Request {
  return new Request('http://localhost/api/test', { headers });
}

describe('getClientIP (#533 — XFF spoofing)', () => {
  it('prefers X-Real-IP (set by our nginx from $remote_addr)', () => {
    expect(
      getClientIP(req({ 'x-real-ip': '203.0.113.10', 'x-forwarded-for': '1.2.3.4, 203.0.113.10' }))
    ).toBe('203.0.113.10');
  });

  it('ignores a client-supplied first XFF entry when X-Real-IP is present', () => {
    expect(
      getClientIP(req({ 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '6.6.6.6' }))
    ).toBe('198.51.100.7');
  });

  it('falls back to the LAST XFF entry (the one our proxy appended)', () => {
    expect(getClientIP(req({ 'x-forwarded-for': '6.6.6.6, 7.7.7.7, 203.0.113.10' }))).toBe(
      '203.0.113.10'
    );
  });

  it('handles a single XFF entry', () => {
    expect(getClientIP(req({ 'x-forwarded-for': '203.0.113.10' }))).toBe('203.0.113.10');
  });

  it("returns 'unknown' with no proxy headers", () => {
    expect(getClientIP(req({}))).toBe('unknown');
  });

  it('trims whitespace', () => {
    expect(getClientIP(req({ 'x-real-ip': '  203.0.113.10 ' }))).toBe('203.0.113.10');
  });
});
