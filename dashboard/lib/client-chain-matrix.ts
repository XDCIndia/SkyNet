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
import { syncInfoLabel } from './stats-row';
import { measuredValue, unmeasured, type Measured } from './measured-contract';

export interface ClientChainMatrixEntry extends ClientDiversityEntry {
  chainId: number;
  /** Reported sync flags (#1851). Optional — absent for old clients that
   *  never report them. Used only to summarise each client row's observed
   *  sync type(s); never affects coverage. */
  syncMode?: string | null;
  gcMode?: string | null;
  stateScheme?: string | null;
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
  /** Distinct observed sync-type labels (#1851 `syncInfoLabel`, e.g.
   *  "snap · archive") for this client across the passed chains, sorted.
   *  Empty when no node of this client reported sync flags. */
  syncTypes: string[];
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

  // Per-client distinct observed sync-type labels, keyed by the SAME
  // parseClient key the rows use — reused, never a second parse rule. Iterates
  // the raw `entries` (which carry the optional sync flags) rather than the
  // aggregated groups (which drop them).
  const syncByKey = new Map<string, Set<string>>();
  for (const e of entries) {
    if (!chainIdSet.has(e.chainId)) continue;
    const label = syncInfoLabel(e);
    if (!label) continue;
    const key = parseClient(e.clientType, e.clientVersion).key;
    let set = syncByKey.get(key);
    if (!set) { set = new Set(); syncByKey.set(key, set); }
    set.add(label);
  }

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
      syncTypes: Array.from(syncByKey.get(key) ?? []).sort(),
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

/**
 * Per-chain client strip (#972 — regression fix for #952/#925 step 5).
 *
 * Step 5 replaced the per-chain `ClientDiversity` panel with the fleet-wide
 * matrix above and gated the matrix to `selected === 'all'` (correctly —
 * RT-SERVER-2 narrows the WS `nodes` payload to one chain once a chain is
 * selected, so an un-gated matrix would collapse to a degenerate single
 * column). But that left drill-in views (`?net=34093` etc.) with NO client
 * information at all, losing the owner's original per-chain ask ("besu,
 * nethermind, reth and other client are yet to sync" on a given network).
 *
 * This reuses `computeClientCoverage()` verbatim — the same single coverage
 * rule the matrix uses — rather than inventing a second one, so the two
 * views can never disagree about the same chain's coverage.
 *
 * The one honest subtlety: `computeClientCoverage`'s `absent-elsewhere` vs
 * `absent-fleet` split requires genuine fleet-wide entries (nodes from
 * chains other than the one being viewed) to tell "running elsewhere" apart
 * from "nowhere at all". Once RT-SERVER-2 has narrowed the WS payload to the
 * selected chain, `fleetEntries` degenerates to exactly the same nodes as
 * `chainEntries` — there is no "elsewhere" left in the data at all, not
 * because the fleet doesn't have one, but because this view can no longer
 * see it. Passing that degenerate set to `computeClientCoverage` as-is would
 * make it report `absent-fleet` ("not deployed on any network") for a client
 * that may well be running on ten other chains — a guess dressed up as a
 * measurement. So this function checks, at call time, whether `fleetEntries`
 * actually carries a chain id other than `chainId` (real cross-chain
 * visibility — e.g. a still-fleet-wide `initialData` snapshot from before a
 * client-side drill-in, or the matrix's own entries before RT-SERVER-2's
 * narrow completes). When it does, the two absent states are trusted
 * verbatim. When it doesn't, every absent-but-expected client is reported as
 * `unmeasured` with the cause named (RT-SERVER-2's narrowing), never
 * relabeled as `absent-fleet` — this is the one case where the shared
 * coverage rule's own conclusion is deliberately NOT surfaced, because this
 * caller knows something the function itself does not: that its `fleetGroups`
 * input isn't real fleet data here.
 */
export interface ChainClientStripEntry {
  key: string;
  name: string;
  /** True for a `KNOWN_CLIENT_KEYS` member — the coverage-eligible domain,
   *  identical to the matrix's row split (xOne in, classic xdc out — #935). */
  expected: boolean;
  /** Node count + share on THIS chain. Always a real measurement straight
   *  from `chainEntries` — never guessed, regardless of `fleetContextAvailable`. */
  presence: Measured<{ count: number; pct: number }>;
  /** Set only alongside an unmeasured presence. `computeClientCoverage`'s own
   *  two states when fleet context was genuinely available; `'unknown-elsewhere'`
   *  — a third, strip-local state, never fed back into the shared coverage
   *  rule — when it wasn't. */
  coverageState?: ClientCoverageState | 'unknown-elsewhere';
}

export interface ChainClientStrip {
  chainId: number;
  entries: ChainClientStripEntry[];
  /** Whether `fleetEntries` (as passed to `buildChainClientStrip`) carried at
   *  least one node from a chain other than `chainId` — i.e. this render
   *  actually had cross-chain visibility, distinct from RT-SERVER-2 having
   *  already narrowed everything down to one chain. */
  fleetContextAvailable: boolean;
}

const NARROWED_PAYLOAD_REASON =
  "the WS payload for a selected chain is narrowed to that chain only (RT-SERVER-2) — whether this client is running elsewhere in the fleet or nowhere at all can't be told from here.";

/**
 * Build the per-chain strip. `chainEntries` is the selected chain's own node
 * list (e.g. the page's `filteredNodes`, active-filtered). `fleetEntries` is
 * whatever fleet-wide-by-construction entries the caller has cheaply on hand
 * (e.g. `clientMatrixEntries` and/or a still-unnarrowed `initialData` node
 * list) — it is allowed to be chain-scoped too; this function detects that
 * itself rather than trusting a caller-supplied flag.
 */
export function buildChainClientStrip(
  chainId: number,
  chainEntries: readonly ClientDiversityEntry[],
  fleetEntries: readonly ClientChainMatrixEntry[],
  knownKeys: readonly string[] = KNOWN_CLIENT_KEYS
): ChainClientStrip {
  const chainGroups = aggregateClientDiversity([...chainEntries]);
  const fleetContextAvailable = fleetEntries.some((e) => e.chainId !== chainId);
  // Degenerate fallback (chainGroups standing in for fleetGroups) mirrors
  // computeClientCoverage's own documented "same value for both" case: every
  // absent key comes back 'absent-fleet' — deliberately relabeled below,
  // never shown to the user under that name, since it isn't a real fleet read.
  const fleetGroups = fleetContextAvailable ? aggregateClientDiversity([...fleetEntries]) : chainGroups;

  const coverage = computeClientCoverage(chainGroups, fleetGroups, knownKeys);

  const entries: ChainClientStripEntry[] = coverage.map((c) => {
    if (c.state === 'present') {
      return { key: c.key, name: c.name, expected: knownKeys.includes(c.key), presence: c.presence };
    }
    if (!fleetContextAvailable) {
      return {
        key: c.key,
        name: c.name,
        expected: true,
        presence: unmeasured(`${c.name}: ${NARROWED_PAYLOAD_REASON}`),
        coverageState: 'unknown-elsewhere',
      };
    }
    return { key: c.key, name: c.name, expected: true, presence: c.presence, coverageState: c.state };
  });

  return { chainId, entries, fleetContextAvailable };
}
