// Per-node authentication for the ethstats hello handshake (#585).
//
// Historically the shared ETHSTATS_WS_SECRET authenticated ANY node name, so
// one leaked fleet-wide credential could squat any node's (name, chain_id)
// row and fabricate its blocks/stats/latency. This module lets a node hello
// with its OWN api_keys key (bound to the hello's name AND chain) and reports
// how each session authenticated, so the managed fleet can migrate off the
// shared secret and the squat guard (#586) can be enforced safely.
//
// The presented key is compared the same way REST auth does it (lib/auth.ts):
// hashed with hashApiKey() and matched against key_hash, with a time-boxed
// plaintext fallback for any row migration 226 hasn't backfilled yet (#975)
// — one comparison convention, no parallel scheme.

import { validateSecret } from './ethstats-ingest';
import { hashApiKey } from './api-keys';
import { checkDenylist } from './ingest/denylist';

/** Minimal pool shape so unit tests can stub query(). */
export interface Queryable {
  query(
    text: string,
    params: unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export type HelloAuthMode = 'shared' | 'keyed' | 'public';

/**
 * The public-tier login word. It is not a credential: the xone.sh installer
 * (xOne.Sh#323) sends it by default so new nodes can report without a shared
 * secret. A session using it can only report names that hold no active
 * per-node key, so it can never take over a keyed node.
 */
export const PUBLIC_LOGIN = 'public';

export interface HelloAuthDecision {
  ok: boolean;
  /** How the session authenticated — logged as auth_mode for cutover observability. */
  mode?: HelloAuthMode;
  /**
   * True when the name holds an active per-node key but the session used the
   * shared secret. Logged as `ethstats_shared_on_keyed_name` — the migration
   * checklist for #586 enforcement.
   */
  sharedOnKeyedName?: boolean;
  /**
   * True when the key-state lookup itself failed (DB error). The shared
   * secret is then accepted without the keyed-name check (fail-open for
   * availability) — see the decision table below.
   */
  keyStateError?: boolean;
  reason?:
    | 'invalid-secret'
    | 'name-registered'
    | 'shared-secret-disabled'
    | 'denylisted'
    | 'key-state-unavailable';
}

export interface HelloAuthOptions {
  /**
   * #586: refuse the shared secret for names that hold an active per-node
   * key ('name registered — node key required'). Ships default-ON
   * (fail-closed); the live rollout sets ETHSTATS_ENFORCE_KEYED_NAMES=0
   * until the keyed reporters migrate (see ethstats_shared_on_keyed_name).
   */
  enforceKeyedNames?: boolean;
  /**
   * #586: full cutover — refuse the shared secret for ALL names. Only after
   * every reporter (incl. the community fleet, #479) has a per-node key.
   */
  sharedSecretDisabled?: boolean;
  /**
   * Accept the public-tier login `public` (see PUBLIC_LOGIN) for names that
   * hold no active per-node key. Default ON; the server turns it off with
   * ETHSTATS_PUBLIC_LOGIN=0. Independent of sharedSecretDisabled, because the
   * public tier is not the shared secret.
   */
  publicLogin?: boolean;
}

export interface HelloAuthInput {
  secret: string;
  /** hello.id — the node name the session is asking to report as. */
  name: string;
  /** Chain from hello.info.net; undefined (→ NULL) is matched with IS NOT DISTINCT FROM. */
  chainId?: number;
  /** Raw ETHSTATS_WS_SECRET value ('|'-separated list); '' disables shared auth. */
  sharedSecretsRaw: string;
  /** Peer IP for the ingest denylist (#1141); omitted = IP rules skipped. */
  remoteIp?: string;
}

// One round trip per hello: does this (name, chain) hold an active key, and
// does the presented secret match it? Both EXISTS probes are indexed
// (idx_api_keys_node / nodes UNIQUE(name, chain_id)).
const KEY_STATE_SQL = `
SELECT
  EXISTS (
    SELECT 1 FROM skynet.nodes n
    JOIN skynet.api_keys k ON k.node_id = n.id
    WHERE n.name = $1 AND n.chain_id IS NOT DISTINCT FROM $2 AND k.is_active
  ) AS has_key,
  EXISTS (
    SELECT 1 FROM skynet.nodes n
    JOIN skynet.api_keys k ON k.node_id = n.id
    WHERE n.name = $1 AND n.chain_id IS NOT DISTINCT FROM $2 AND k.is_active
      AND (k.key_hash = $3 OR (k.key_hash IS NULL AND k.key = $4))
  ) AS key_match`;

/**
 * Decide how (or whether) a hello authenticates.
 *
 * Decision table (options from #586):
 *  - presented secret matches the node's own active key for (name, chain)
 *      → keyed (works even when the shared secret is disabled/unset)
 *  - presented secret is the public-tier login and publicLogin is on
 *      → public if the name holds no active key; rejected 'name-registered'
 *        if it does (always, whatever enforceKeyedNames says); rejected
 *        'key-state-unavailable' if the lookup failed (fail CLOSED here,
 *        unlike the shared secret, because `public` is not a secret)
 *  - presented secret matches the shared secret, but sharedSecretDisabled
 *      → rejected 'shared-secret-disabled'
 *  - presented secret matches the shared secret, enforceKeyedNames is on and
 *    the name holds an active key
 *      → rejected 'name-registered' (the squat guard)
 *  - presented secret matches the shared secret
 *      → shared; flagged sharedOnKeyedName when the name is keyed
 *  - otherwise → rejected 'invalid-secret'
 *
 * A DB error on the key-state lookup fails OPEN for shared-secret hellos
 * (keyStateError: true): a database blip must not black out fleet ingest,
 * and the keyed path simply can't be offered without the lookup. Bounded by
 * the hello deadline + per-IP connection cap (#567).
 *
 * #975: the key_match arm above compares k.key_hash (hash-at-rest), with a
 * `key_hash IS NULL AND k.key = $4` fallback that is time-boxed to the
 * migration-226 backfill race and should be removed once
 * `SELECT count(*) FROM skynet.api_keys WHERE is_active AND key_hash IS NULL`
 * is confirmed 0 in production.
 */
export async function resolveHelloAuth(
  db: Queryable,
  input: HelloAuthInput,
  options: HelloAuthOptions = {},
): Promise<HelloAuthDecision> {
  // #1141: denylist first, before any secret/key work. Fails open on DB error.
  const denied = await checkDenylist(db, {
    ip: input.remoteIp,
    nodeId: input.name,
    chain: input.chainId,
  });
  if (denied) return { ok: false, reason: 'denylisted' };

  let hasKey = false;
  let keyMatch = false;
  let keyStateError = false;
  // #975: hashApiKey() runs OUTSIDE the try/catch below on purpose. That
  // catch's only job is to set keyStateError — the fail-OPEN-for-shared-
  // secret signal for an actual DB failure — so a hashing failure caught
  // there would be silently indistinguishable from a DB blip and would fail
  // open for shared-secret hellos. hashApiKey never throws for a string
  // input, but keeping it out of the catch means it never could be mistaken
  // for a key-state error even if that changes.
  const secretHash = hashApiKey(input.secret);
  try {
    const res = await db.query(KEY_STATE_SQL, [
      input.name,
      input.chainId ?? null,
      secretHash,
      input.secret,
    ]);
    hasKey = Boolean(res.rows[0]?.has_key);
    keyMatch = Boolean(res.rows[0]?.key_match);
  } catch {
    keyStateError = true;
  }

  if (keyMatch) {
    return { ok: true, mode: 'keyed', keyStateError };
  }
  if (options.publicLogin !== false && validateSecret(input.secret, PUBLIC_LOGIN)) {
    if (keyStateError) {
      return { ok: false, reason: 'key-state-unavailable', keyStateError };
    }
    if (hasKey) {
      return { ok: false, reason: 'name-registered', keyStateError };
    }
    return { ok: true, mode: 'public', sharedOnKeyedName: false, keyStateError };
  }
  const sharedOk =
    Boolean(input.sharedSecretsRaw) &&
    validateSecret(input.secret, input.sharedSecretsRaw);
  if (sharedOk && options.sharedSecretDisabled) {
    return { ok: false, reason: 'shared-secret-disabled', keyStateError };
  }
  if (sharedOk) {
    if (options.enforceKeyedNames && hasKey) {
      return { ok: false, reason: 'name-registered', keyStateError };
    }
    return {
      ok: true,
      mode: 'shared',
      sharedOnKeyedName: hasKey,
      keyStateError,
    };
  }
  return { ok: false, reason: 'invalid-secret', keyStateError };
}
