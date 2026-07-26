import { describe, it, expect } from 'vitest';
import { resolveHelloAuth, type Queryable } from '@/lib/ethstats-auth';

// #585: per-node keyed hello — the shared secret must no longer be the only
// way in, and usage of it on keyed names must be observable for the #586
// cutover.

const SHARED = 'fleet-shared-secret';

/** Stub pool returning a fixed key-state row; records the params it saw. */
function stubDb(hasKey: boolean, keyMatch: boolean) {
  const calls: unknown[][] = [];
  const db: Queryable = {
    async query(_text: string, params: unknown[]) {
      calls.push(params);
      return { rows: [{ has_key: hasKey, key_match: keyMatch }] };
    },
  };
  return { db, calls };
}

const failingDb: Queryable = {
  async query() {
    throw new Error('connection reset');
  },
};

describe('resolveHelloAuth (#585)', () => {
  it('accepts the shared secret for an unkeyed name (community fleet unaffected)', async () => {
    const { db } = stubDb(false, false);
    const d = await resolveHelloAuth(db, {
      secret: SHARED, name: 'community-node-1', chainId: 50, sharedSecretsRaw: SHARED,
    });
    expect(d).toMatchObject({ ok: true, mode: 'shared', sharedOnKeyedName: false });
  });

  it('accepts the shared secret for a keyed name but flags sharedOnKeyedName (shadow log)', async () => {
    const { db } = stubDb(true, false);
    const d = await resolveHelloAuth(db, {
      secret: SHARED, name: 'xdc168-fast-mainnet', chainId: 50, sharedSecretsRaw: SHARED,
    });
    expect(d).toMatchObject({ ok: true, mode: 'shared', sharedOnKeyedName: true });
  });

  it("accepts a node's own key bound to (name, chain)", async () => {
    const { db, calls } = stubDb(true, true);
    const d = await resolveHelloAuth(db, {
      secret: 'node-key-abc', name: 'gp5-109-mainnet', chainId: 50, sharedSecretsRaw: SHARED,
    });
    expect(d).toMatchObject({ ok: true, mode: 'keyed' });
    // The lookup binds key AND name AND chain in one query.
    expect(calls[0]).toEqual(['gp5-109-mainnet', 50, 'node-key-abc']);
  });

  it("rejects node A's key presented under node B's name (no cross-squat)", async () => {
    const { db } = stubDb(true, false); // name B is keyed, but not by THIS key
    const d = await resolveHelloAuth(db, {
      secret: 'node-a-key', name: 'node-b', chainId: 50, sharedSecretsRaw: SHARED,
    });
    expect(d).toMatchObject({ ok: false, reason: 'invalid-secret' });
  });

  it('passes NULL chainId through for IS NOT DISTINCT FROM (035 pattern)', async () => {
    const { db, calls } = stubDb(true, true);
    const d = await resolveHelloAuth(db, {
      secret: 'node-key-abc', name: 'legacy-no-chain', chainId: undefined, sharedSecretsRaw: SHARED,
    });
    expect(d).toMatchObject({ ok: true, mode: 'keyed' });
    expect(calls[0]?.[1]).toBeNull();
  });

  it('keyed hello works even when the shared secret is unset (shared fail-closed preserved)', async () => {
    const { db } = stubDb(true, true);
    const d = await resolveHelloAuth(db, {
      secret: 'node-key-abc', name: 'gp5-109-mainnet', chainId: 50, sharedSecretsRaw: '',
    });
    expect(d).toMatchObject({ ok: true, mode: 'keyed' });
  });

  it('rejects a wrong secret outright', async () => {
    const { db } = stubDb(false, false);
    const d = await resolveHelloAuth(db, {
      secret: 'nope', name: 'anything', chainId: 50, sharedSecretsRaw: SHARED,
    });
    expect(d).toMatchObject({ ok: false, reason: 'invalid-secret' });
  });

  it('DB error fails OPEN for a valid shared secret, flagged keyStateError', async () => {
    const d = await resolveHelloAuth(failingDb, {
      secret: SHARED, name: 'gp5-109-mainnet', chainId: 50, sharedSecretsRaw: SHARED,
    });
    expect(d).toMatchObject({ ok: true, mode: 'shared', keyStateError: true });
  });

  it('DB error still rejects an invalid secret (fail-open never invents auth)', async () => {
    const d = await resolveHelloAuth(failingDb, {
      secret: 'nope', name: 'anything', chainId: 50, sharedSecretsRaw: SHARED,
    });
    expect(d).toMatchObject({ ok: false, reason: 'invalid-secret', keyStateError: true });
  });
});

describe('resolveHelloAuth enforcement knobs (#586)', () => {
  it('enforceKeyedNames rejects a shared-secret hello on a keyed name', async () => {
    const { db } = stubDb(true, false);
    const d = await resolveHelloAuth(
      db,
      { secret: SHARED, name: 'xdc168-fast-mainnet', chainId: 50, sharedSecretsRaw: SHARED },
      { enforceKeyedNames: true },
    );
    expect(d).toMatchObject({ ok: false, reason: 'name-registered' });
  });

  it('enforceKeyedNames still accepts shared for unkeyed names (community fleet)', async () => {
    const { db } = stubDb(false, false);
    const d = await resolveHelloAuth(
      db,
      { secret: SHARED, name: 'community-node-1', chainId: 50, sharedSecretsRaw: SHARED },
      { enforceKeyedNames: true },
    );
    expect(d).toMatchObject({ ok: true, mode: 'shared', sharedOnKeyedName: false });
  });

  it('enforceKeyedNames accepts the keyed hello for the same name', async () => {
    const { db } = stubDb(true, true);
    const d = await resolveHelloAuth(
      db,
      { secret: 'node-key-abc', name: 'xdc168-fast-mainnet', chainId: 50, sharedSecretsRaw: SHARED },
      { enforceKeyedNames: true },
    );
    expect(d).toMatchObject({ ok: true, mode: 'keyed' });
  });

  it('sharedSecretDisabled refuses the shared secret even for unkeyed names', async () => {
    const { db } = stubDb(false, false);
    const d = await resolveHelloAuth(
      db,
      { secret: SHARED, name: 'community-node-1', chainId: 50, sharedSecretsRaw: SHARED },
      { sharedSecretDisabled: true },
    );
    expect(d).toMatchObject({ ok: false, reason: 'shared-secret-disabled' });
  });

  it('sharedSecretDisabled still accepts keyed hellos (cutover target state)', async () => {
    const { db } = stubDb(true, true);
    const d = await resolveHelloAuth(
      db,
      { secret: 'node-key-abc', name: 'gp5-109-mainnet', chainId: 50, sharedSecretsRaw: SHARED },
      { sharedSecretDisabled: true, enforceKeyedNames: true },
    );
    expect(d).toMatchObject({ ok: true, mode: 'keyed' });
  });

  it('DB error under enforcement fails OPEN for a valid shared secret (hasKey unknown)', async () => {
    const d = await resolveHelloAuth(
      failingDb,
      { secret: SHARED, name: 'xdc168-fast-mainnet', chainId: 50, sharedSecretsRaw: SHARED },
      { enforceKeyedNames: true },
    );
    expect(d).toMatchObject({ ok: true, mode: 'shared', keyStateError: true });
  });

  it('invalid secret on a keyed name under enforcement stays invalid-secret (guard only gates shared)', async () => {
    const { db } = stubDb(true, false);
    const d = await resolveHelloAuth(
      db,
      { secret: 'nope', name: 'xdc168-fast-mainnet', chainId: 50, sharedSecretsRaw: SHARED },
      { enforceKeyedNames: true },
    );
    expect(d).toMatchObject({ ok: false, reason: 'invalid-secret' });
  });
});
