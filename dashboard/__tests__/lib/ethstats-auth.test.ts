import { describe, it, expect } from 'vitest';
import { resolveHelloAuth, type Queryable } from '@/lib/ethstats-auth';
import { hashApiKey } from '@/lib/api-keys';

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
    // The lookup binds key AND name AND chain in one query. #975: the
    // key-match arm compares a hash, not the plaintext secret — the 3rd
    // bound param is hashApiKey(secret), never the raw secret itself (the
    // raw secret is still passed as the 4th param for the time-boxed
    // plaintext fallback).
    expect(calls[0]).toEqual([
      'gp5-109-mainnet',
      50,
      hashApiKey('node-key-abc'),
      'node-key-abc',
    ]);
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

describe('resolveHelloAuth — #975 verifies against key_hash, not plaintext key', () => {
  /**
   * Models a real skynet.api_keys row plus the actual KEY_STATE_SQL match
   * semantics (`k.key_hash = $3 OR (k.key_hash IS NULL AND k.key = $4)`),
   * evaluated here against whatever params resolveHelloAuth actually sends.
   * Unlike stubDb above (a canned has_key/key_match regardless of what was
   * queried), this fails the way the real table would if resolveHelloAuth
   * regressed to comparing the plaintext secret straight against $3 (the
   * pre-#975 query shape) instead of hashing it first — which is the exact
   * defect #975 reports.
   */
  function rowDb(row: { key: string | null; key_hash: string | null; is_active: boolean }): Queryable {
    return {
      async query(_text, params) {
        const [, , hash, secret] = params as [string, number | null, string, string | undefined];
        const keyMatch =
          row.is_active &&
          (row.key_hash !== null ? row.key_hash === hash : row.key === secret);
        return { rows: [{ has_key: row.is_active, key_match: keyMatch }] };
      },
    };
  }

  it('authenticates a hashed row when the presented secret hashes to key_hash', async () => {
    const db = rowDb({ key: null, key_hash: hashApiKey('the-real-key'), is_active: true });
    const d = await resolveHelloAuth(db, {
      secret: 'the-real-key', name: 'node-a', chainId: 50, sharedSecretsRaw: '',
    });
    expect(d).toMatchObject({ ok: true, mode: 'keyed' });
  });

  it('rejects a stale plaintext value once the row has been migrated to key_hash', async () => {
    // The exact bug #975 reports: a row whose key_hash was backfilled from a
    // DIFFERENT key than whatever plaintext copy still sits in `key`.
    // Comparing against plaintext (the pre-fix behavior) would wrongly
    // accept this.
    const db = rowDb({
      key: 'stale-plaintext-copy',
      key_hash: hashApiKey('the-real-key'),
      is_active: true,
    });
    const d = await resolveHelloAuth(db, {
      secret: 'stale-plaintext-copy', name: 'node-a', chainId: 50, sharedSecretsRaw: '',
    });
    expect(d).toMatchObject({ ok: false, reason: 'invalid-secret' });
  });

  it('accepts the time-boxed plaintext fallback only while key_hash is still NULL', async () => {
    // Covers the migration-226 deploy-order race: a row not yet backfilled
    // must keep authenticating on its plaintext key until the backfill runs
    // — the live fleet must never be locked out mid-rollout.
    const db = rowDb({ key: 'not-yet-hashed-key', key_hash: null, is_active: true });
    const d = await resolveHelloAuth(db, {
      secret: 'not-yet-hashed-key', name: 'node-a', chainId: 50, sharedSecretsRaw: '',
    });
    expect(d).toMatchObject({ ok: true, mode: 'keyed' });
  });
});

describe('resolveHelloAuth public-tier login', () => {
  it('accepts `public` for an unkeyed name even when no shared secret is configured', async () => {
    const { db } = stubDb(false, false);
    const d = await resolveHelloAuth(db, {
      secret: 'public', name: 'xone-3f9a1c', chainId: 50, sharedSecretsRaw: '',
    });
    expect(d).toMatchObject({ ok: true, mode: 'public', sharedOnKeyedName: false });
  });

  it('accepts `public` alongside the existing shared secret, which keeps working', async () => {
    const { db } = stubDb(false, false);
    const pub = await resolveHelloAuth(db, {
      secret: 'public', name: 'a', chainId: 50, sharedSecretsRaw: SHARED,
    });
    const old = await resolveHelloAuth(db, {
      secret: SHARED, name: 'b', chainId: 50, sharedSecretsRaw: SHARED,
    });
    expect(pub).toMatchObject({ ok: true, mode: 'public' });
    expect(old).toMatchObject({ ok: true, mode: 'shared' });
  });

  it('refuses `public` for a name holding an active key, even with enforceKeyedNames off', async () => {
    const { db } = stubDb(true, false);
    const d = await resolveHelloAuth(
      db,
      { secret: 'public', name: 'xdc168-fast-mainnet', chainId: 50, sharedSecretsRaw: SHARED },
      { enforceKeyedNames: false },
    );
    expect(d).toMatchObject({ ok: false, reason: 'name-registered' });
  });

  it('still accepts public when the shared secret is disabled (cutover does not kill the public tier)', async () => {
    const { db } = stubDb(false, false);
    const d = await resolveHelloAuth(
      db,
      { secret: 'public', name: 'xone-1', chainId: 50, sharedSecretsRaw: SHARED },
      { sharedSecretDisabled: true },
    );
    expect(d).toMatchObject({ ok: true, mode: 'public' });
  });

  it('is refused when publicLogin is off', async () => {
    const { db } = stubDb(false, false);
    const d = await resolveHelloAuth(
      db,
      { secret: 'public', name: 'xone-1', chainId: 50, sharedSecretsRaw: SHARED },
      { publicLogin: false },
    );
    expect(d).toMatchObject({ ok: false, reason: 'invalid-secret' });
  });

  it('fails CLOSED on a key-state DB error (public is not a secret)', async () => {
    const d = await resolveHelloAuth(failingDb, {
      secret: 'public', name: 'xone-1', chainId: 50, sharedSecretsRaw: SHARED,
    });
    expect(d).toMatchObject({ ok: false, reason: 'key-state-unavailable' });
  });

  it('a node key still wins over the public tier', async () => {
    const { db } = stubDb(true, true);
    const d = await resolveHelloAuth(db, {
      secret: 'public', name: 'n', chainId: 50, sharedSecretsRaw: SHARED,
    });
    expect(d).toMatchObject({ ok: true, mode: 'keyed' });
  });

  it('does not accept look-alikes of the public word', async () => {
    const { db } = stubDb(false, false);
    for (const secret of ['Public', 'public ', 'publi', '']) {
      const d = await resolveHelloAuth(db, { secret, name: 'x', chainId: 50, sharedSecretsRaw: SHARED });
      expect(d.ok).toBe(false);
    }
  });
});
