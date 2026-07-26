import { describe, it, expect } from 'vitest';
import { getClientDisplayName } from '@/lib/formatters';

describe('getClientDisplayName (#409)', () => {
  it('returns "Unknown" when clientType is missing', () => {
    expect(getClientDisplayName(undefined, 'v1.0.0')).toBe('Unknown');
    expect(getClientDisplayName('')).toBe('Unknown');
  });

  it('maps geth running the XDC client (v2.6.x) to "XDC"', () => {
    expect(getClientDisplayName('geth', 'Geth/v2.6.8-stable/linux-amd64')).toBe('XDC');
    expect(getClientDisplayName('geth', 'XDC/v2.6.1/linux-amd64')).toBe('XDC');
  });

  it('does not map plain geth builds to "XDC"', () => {
    expect(getClientDisplayName('geth', 'Geth/v1.13.14-stable/linux-amd64')).toBe('Geth');
  });

  it('capitalizes other client types', () => {
    expect(getClientDisplayName('erigon', 'erigon/2.58.2')).toBe('Erigon');
    expect(getClientDisplayName('nethermind')).toBe('Nethermind');
  });
});
