import { describe, it, expect } from 'vitest';
import { parseCustomChains, loadCustomChainsAtStartup } from '@/lib/chains-custom';
import { getChainConfig, hasRegistryEntry, hasVerifiedConstants } from '@/lib/chains';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const chain = (o: Record<string, unknown> = {}) => ({
  chainId: 777001, network: 'devnet-a', name: 'Dev A', epochLength: 900, quorum: 3, masternodeCount: 4, ...o,
});
const file = (...c: unknown[]) => JSON.stringify({ chains: c });

describe('custom chains (#1136)', () => {
  it('accepts a valid file and marks entries unverified', () => {
    const r = parseCustomChains(file(chain({ explorerBaseUrl: 'https://e.example.com', rpcEnvKey: 'DEVA_RPC_URL' })));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.chains[0]!.constantsVerified).toBe(false);
      expect(r.chains[0]!.features.explorer).toBe(true);
    }
  });

  it('rejects duplicate ids, built-in ids, and bad quorum', () => {
    expect(parseCustomChains(file(chain(), chain({ network: 'other' })))).toMatchObject({ ok: false });
    expect(parseCustomChains(file(chain({ chainId: 50 })))).toMatchObject({ ok: false });
    expect(parseCustomChains(file(chain({ network: 'mainnet' })))).toMatchObject({ ok: false });
    const bad = parseCustomChains(file(chain({ quorum: 9 })));
    expect(bad).toMatchObject({ ok: false });
    expect(parseCustomChains('{nope')).toMatchObject({ ok: false });
    expect(parseCustomChains(file(chain({ constantsVerified: true })))).toMatchObject({ ok: false });
  });

  it('loads a file at startup, never overriding built-ins', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'chains-')), 'chains.json');
    fs.writeFileSync(f, file(chain({ chainId: 777002, network: 'devnet-b' })));
    expect(loadCustomChainsAtStartup(f)).toBe(1);
    expect(hasRegistryEntry(777002)).toBe(true);
    expect(hasVerifiedConstants(777002)).toBe(false);
    expect(getChainConfig(50).name).toBe('XDC Mainnet');
    fs.writeFileSync(f, '{}');
    expect(loadCustomChainsAtStartup(f)).toBe(0);
  });
});
