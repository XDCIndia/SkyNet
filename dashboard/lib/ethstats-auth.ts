// Per-node authentication for the ethstats hello handshake (#585).
//
// Historically the shared ETHSTATS_WS_SECRET authenticated ANY node name, so
// one leaked fleet-wide credential could squat any node's (name, chain_id)
// row and fabricate its blocks/stats/latency. This module lets a node hello
// with its OWN api_keys key (bound to the hello's name AND chain) and reports
// how each session authenticated, so the managed fleet can migrate off the
// shared secret and the squat guard (#586) can be enforced safely.
//
// The presented key is compared the same way REST auth does it
// (lib/auth.ts: `WHERE key = $1 AND is_active = true`) — one comparison
// convention, no parallel scheme.

import { validateSecret } from './ethstats-ingest';

/** Minimal pool shape so unit tests can stub query(). */
export interface Queryable {
  query(
    text: string,
    params: unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export type HelloAuthMode = 'shared' | 'keyed';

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
  reason?: 'invalid-secret';
}

export interface HelloAuthInput {
  secret: string;
  /** hello.id — the node name the session is asking to report as. */
  name: string;
  /** Chain from hello.info.net; undefined (→ NULL) is matched with IS NOT DISTINCT FROM. */
  chainId?: number;
  /** Raw ETHSTATS_WS_SECRET value (''-separated list); '' disables shared auth. */
  sharedSecretsRaw: string;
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
      AND k.key = $3
  ) AS key_match`;

/**
 * Decide how (or whether) a hello authenticates.
 *
 * Decision table:
 *  - presented secret matches the node's own active key for (name, chain)
 *      → keyed (works even when the shared secret is unset/misconfigured)
 *  - presented secret matches the shared secret
 *      → shared; flagged sharedOnKeyedName when the name is keyed
 *  - otherwise → rejected
 *
 * A DB error on the key-state lookup fails OPEN for shared-secret hellos
 * (keyStateError: true): a database blip must not black out fleet ingest,
 * and the keyed path simply can't be offered without the lookup. Bounded by
 * the hello deadline + per-IP connection cap (#567).
 */
export async function resolveHelloAuth(
  db: Queryable,
  input: HelloAuthInput,
): Promise<HelloAuthDecision> {
  let hasKey = false;
  let keyMatch = false;
  let keyStateError = false;
  try {
    const res = await db.query(KEY_STATE_SQL, [
      input.name,
      input.chainId ?? null,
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
  if (input.sharedSecretsRaw && validateSecret(input.secret, input.sharedSecretsRaw)) {
    return {
      ok: true,
      mode: 'shared',
      sharedOnKeyedName: hasKey,
      keyStateError,
    };
  }
  return { ok: false, reason: 'invalid-secret', keyStateError };
}
