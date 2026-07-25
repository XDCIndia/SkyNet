import { describe, it, expect } from 'vitest';
import type { IncomingMessage } from 'http';
import { remoteIpFromRequest } from '@/lib/remote-ip';

// #551: standalone WS servers must mirror the hardened getClientIP (#533).

function req(headers: Record<string, string>, remoteAddress = '10.9.9.9'): IncomingMessage {
  return { headers, socket: { remoteAddress } } as unknown as IncomingMessage;
}

describe('remoteIpFromRequest (#551)', () => {
  it('prefers X-Real-IP (set by our nginx to $remote_addr)', () => {
    expect(
      remoteIpFromRequest(req({ 'x-real-ip': '1.2.3.4', 'x-forwarded-for': '9.9.9.9, 1.2.3.4' }))
    ).toBe('1.2.3.4');
  });

  it('takes the LAST XFF entry (the one our proxy appends), not the spoofable first', () => {
    expect(remoteIpFromRequest(req({ 'x-forwarded-for': '6.6.6.6, 7.7.7.7, 1.2.3.4' }))).toBe('1.2.3.4');
  });

  it('handles a single XFF entry', () => {
    expect(remoteIpFromRequest(req({ 'x-forwarded-for': ' 1.2.3.4 ' }))).toBe('1.2.3.4');
  });

  it('falls back to the socket address, then unknown', () => {
    expect(remoteIpFromRequest(req({}))).toBe('10.9.9.9');
    const bare = { headers: {}, socket: {} } as unknown as IncomingMessage;
    expect(remoteIpFromRequest(bare)).toBe('unknown');
  });
});
