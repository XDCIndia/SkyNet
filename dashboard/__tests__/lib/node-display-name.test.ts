import { describe, it, expect } from 'vitest';
import { compactNodeName } from '@/lib/node-display-name';

describe('compactNodeName', () => {
  it('drops the build segment and trailing IP so the distinguishing part shows', () => {
    expect(compactNodeName('xdc02-net2030-geth-v1.17.8-xdc.14-eb5464a0-seal08-135-181-117-109')).toBe('xdc02-net2030-geth-seal08');
    expect(compactNodeName('xdc03-net2030-geth-v1.17.8-xdc.13-7c4bcf50-sync09-167-235-13-113')).toBe('xdc03-net2030-geth-sync09');
  });

  it('keeps distinct inputs distinct', () => {
    const a = compactNodeName('xdc02-net2030-geth-v1.17.8-xdc.14-eb5464a0-seal08-135-181-117-109');
    const b = compactNodeName('xdc02-net2030-geth-v1.17.8-xdc.14-eb5464a0-seal10-135-181-117-109');
    expect(a).not.toBe(b);
  });

  it('leaves names without a build or IP unchanged', () => {
    expect(compactNodeName('Hinata-erigon')).toBe('Hinata-erigon');
    expect(compactNodeName('mainnet-node-7')).toBe('mainnet-node-7');
  });
});
