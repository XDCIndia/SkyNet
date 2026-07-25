import { describe, it, expect } from 'vitest';
import { extractFingerprintIp } from '@/app/api/v1/nodes/identify/route';

describe('extractFingerprintIp (#534)', () => {
  it('parses coinbase@IP:client:network', () => {
    expect(extractFingerprintIp('0xabc123@203.0.113.10:geth:mainnet')).toBe('203.0.113.10');
  });

  it('parses bare @IP (no client/network suffix)', () => {
    expect(extractFingerprintIp('@198.51.100.7')).toBe('198.51.100.7');
  });

  it('parses name@IP:client:network', () => {
    expect(extractFingerprintIp('curltest@10.0.0.5:geth:mainnet')).toBe('10.0.0.5');
  });

  it('returns null without an @ separator', () => {
    expect(extractFingerprintIp('203.0.113.10')).toBeNull();
  });

  it('returns null for empty IP component', () => {
    expect(extractFingerprintIp('coinbase@')).toBeNull();
  });
});
