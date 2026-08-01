/**
 * Client x chain matrix (#925 step 5) — the parity engineer's artifact.
 *
 * Replaces the repeated per-chain `ClientDiversity` panel (one identical
 * stacked-bar-plus-legend structure rendered once per chain, #925's own
 * "repetition of rendering the same structure per chain" complaint) with one
 * table: clients as rows, chains as columns, node counts in cells.
 *
 * Cell semantics reuse `computeClientCoverage()` verbatim — this module does
 * not write a second coverage rule. Two domains of rows exist, and they are
 * treated differently on purpose:
 *
 *   - "Expected" rows (`KNOWN_CLIENT_KEYS`): a zero cell carries a coverage
 *     judgement (`absent-elsewhere` vs `absent-fleet`), because for these
 *     clients "no node here" is meaningful — the fleet is designed to run
 *     them everywhere.
 *   - "Observed-only" rows (any key present in the fleet but NOT in
 *     `KNOWN_CLIENT_KEYS` — today that's classic `xdc` and the ethstats
 *     `unknown` bucket): a zero cell is a measured zero, never a coverage
 *     judgement. This is the #935 decision, applied here: classic `xdc` is
 *     observed on most chains but deliberately excluded from
 *     `KNOWN_CLIENT_KEYS` because mainnet/Apothem are migrating OFF it, not
 *     failing to deploy it — running it through `computeClientCoverage`
 *     would render "not yet syncing here" on exactly the two chains where
 *     that is false. See lib/clients.ts's `KNOWN_CLIENT_KEYS` doc comment.
 */

import {
  aggregateClientDiversity,
  computeClientCoverage,
  parseClient,
  KNOWN_CLIENT_KEYS,
  type ClientCoverageState,
  type ClientDiversityEntry,
} from './clients';
import { measuredValue, unmeasured, type Measured } from './measured-contract';

export interface ClientChainMatrixEntry extends ClientDiversityEntry {
  chainId: number;
}

export interface ClientChainMatrixCell {
  chainId: number;
  /** Node count + share for this client on this chain. `measured: true`
   *  whenever there is a real number to show — including a genuine zero for
   *  an observed-only row (see the module doc comment). `measured: false`
   *  ONLY for an expected client absent on this chain; `reason` is
   *  `computeClientCoverage`'s own text, verbatim. */
  presence: Measured<{ count: number; pct: number }>;
  /** Set only alongside an unmeasured presence — which of the two absent
   *  cases (`absent-elsewhere` running elsewhere in the fleet vs
   *  `absent-fleet` nowhere at all) drives the cell's icon/copy. */
  coverageState?: ClientCoverageState;
}

export interface ClientChainMatrixRow {
  key: string;
  name: string;
  /** True when `key` is one of `KNOWN_CLIENT_KEYS` — the coverage-eligible
   *  domain. False for observed-but-not-expected clients (classic `xdc`,
   *  ethstats' `unknown` bucket, or any future novel client_type). */
  expected: boolean;
  /** Total node count for this client across every column (chain) passed in. */
  fleetCount: number;
  fleetPct: number;
  /** One cell per `chainIds` entry, in the same order. */
  cells: ClientChainMatrixCell[];
}

export interface ClientChainMatrix {
  chainIds: number[];
  rows: ClientChainMatrixRow[];
}

/**
 * Build the matrix. `entries` is the fleet's full (already staleness- and
 * active-filtered, caller's choice) node list with each node's chainId
 * attached; `chainIds` is the column order (typically the fresh-chain list
 * already computed by the page, ascending by id). A chain id present in
 * `entries` but absent from `chainIds` is silently excluded — this mirrors
 * `computeClientCoverage`'s own scoping discipline: the matrix only ever
 * describes the columns the caller asked for.
 */
export function buildClientChainMatrix(
  entries: readonly ClientChainMatrixEntry[],
  chainIds: readonly number[],
  knownKeys: readonly string[] = KNOWN_CLIENT_KEYS
): ClientChainMatrix {
  const chainIdSet = new Set(chainIds);
  const entriesByChain = new Map<number, ClientDiversityEntry[]>();
  for (const id of chainIds) entriesByChain.set(id, []);
  for (const e of entries) {
    if (!chainIdSet.has(e.chainId)) continue;
    entriesByChain.get(e.chainId)!.push(e);
  }

  const fleetEntries = chainIds.flatMap((id) => entriesByChain.get(id) ?? []);
  const fleetGroups = aggregateClientDiversity(fleetEntries);
  const fleetByKey = new Map(fleetGroups.map((g) => [g.key, g]));

  const chainGroupsById = new Map(
    chainIds.map((id) => [id, aggregateClientDiversity(entriesByChain.get(id) ?? [])] as const)
  );
  // One computeClientCoverage() call per chain (not per cell) — the single
  // coverage rule, reused, not reimplemented or re-run more than necessary.
  const coverageById = new Map(
    chainIds.map((id) => [id, computeClientCoverage(chainGroupsById.get(id)!, fleetGroups, knownKeys)] as const)
  );

  // Row domain: KNOWN_CLIENT_KEYS unioned with every key actually observed
  // fleet-wide (#826: chain/client admission is dynamic — a client_type this
  // app has never seen, or the deliberately-unexpected classic xdc, still
  // gets a row if any node anywhere reports it).
  const rowKeys = Array.from(new Set<string>([...knownKeys, ...fleetGroups.map((g) => g.key)]));

  const rows: ClientChainMatrixRow[] = rowKeys.map((key) => {
    const fleetGroup = fleetByKey.get(key);
    const name = fleetGroup?.name ?? parseClient(null, key).name;
    const expected = knownKeys.includes(key);

    const cells: ClientChainMatrixCell[] = chainIds.map((chainId) => {
      const own = chainGroupsById.get(chainId)!.find((g) => g.key === key);
      if (own) {
        return { chainId, presence: measuredValue({ count: own.count, pct: own.pct }) };
      }
      if (!expected) {
        // Observed-but-not-expected: a zero here is a measured fact (we
        // counted; there were none), not a judgement about whether this
        // chain "should" have it — see module doc comment / #935.
        return { chainId, presence: measuredValue({ count: 0, pct: 0 }) };
      }
      const coverage = coverageById.get(chainId)!.find((c) => c.key === key);
      const reason =
        coverage && !coverage.presence.measured
          ? coverage.presence.reason
          : `${name} has no recent node on this chain.`;
      return {
        chainId,
        presence: unmeasured(reason),
        coverageState: coverage?.state ?? 'absent-fleet',
      };
    });

    return {
      key,
      name,
      expected,
      fleetCount: fleetGroup?.count ?? 0,
      fleetPct: fleetGroup?.pct ?? 0,
      cells,
    };
  });

  // Expected clients first (the coverage-eligible, "designed to run
  // everywhere" domain), each group sorted by fleet count descending, then
  // name — mirrors computeClientCoverage's own present-state ordering
  // without inventing a new rule.
  rows.sort((a, b) => {
    if (a.expected !== b.expected) return a.expected ? -1 : 1;
    if (b.fleetCount !== a.fleetCount) return b.fleetCount - a.fleetCount;
    return a.name.localeCompare(b.name);
  });

  return { chainIds: [...chainIds], rows };
}

/**
 * Clients that, on every chain they appear on, run as exactly one node —
 * zero threshold invented: a strict equality check over measured counts.
 * Distinct from `findSuperminorityRisk()` (lib/clients.ts, >66% fleet share):
 * this is a per-chain redundancy fact ("if this one node dies, this chain
 * has no other instance of the client"), not a fleet-dominance one. Only
 * `expected` rows are considered — an observed-only row (classic xdc) being
 * single-instance somewhere is not a fleet-design risk the way an expected
 * client's lack of redundancy is.
 */
export function findSingleInstanceEverywhere(matrix: ClientChainMatrix): ClientChainMatrixRow[] {
  return matrix.rows.filter((row) => {
    if (!row.expected) return false;
    const presentCells = row.cells.filter((c) => c.presence.measured && c.presence.value.count > 0);
    return presentCells.length > 0 && presentCells.every((c) => c.presence.measured && c.presence.value.count === 1);
  });
}
