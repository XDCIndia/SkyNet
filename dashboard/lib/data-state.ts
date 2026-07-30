/**
 * Shared DataState contract (#889, refs #883).
 *
 * Nine production incidents trace to one ambiguity: a page collapses
 * "haven't loaded yet", "loaded and genuinely empty", "no data source exists
 * for this metric" and "the fetch failed" into the same success-shaped calm,
 * because each page hand-rolls its own loading/empty/error handling and
 * nothing forces the four states apart. The concrete instance that named
 * this class: `/alerts` rendered "All clear — no active alerts" *before the
 * first fetch resolved* — a false all-clear on live operator data.
 *
 * This module encodes the four states as a discriminated union so a
 * consumer cannot construct 'unmeasured' without a reason, and the render
 * layer (components/ui/DataState.tsx) cannot show the "real" content
 * (children — the branch where a fabricated 0 would hide) for anything
 * other than 'ready'. That is the structural fix: it does not just
 * recommend distinguishing the four states, it makes the shortcut (skip the
 * check, render the value) unavailable.
 *
 *   - loading     — the fetch is in flight. Never render empty/ready copy.
 *   - error       — the fetch failed. Never silently fall through to empty
 *                    (the /security KYC panel's `.catch(() => {})` bug).
 *   - empty       — the source was read successfully and has zero rows.
 *   - unmeasured  — there is no data *source* to read at all (no writer, no
 *                    agent on this node, a collector that's down). Requires
 *                    a `reason` — the type does not allow constructing this
 *                    state without one. Never render a 0 or blank for this;
 *                    that is exactly the #850/#883 defect shape.
 *   - ready       — real data. Only this state renders `children`.
 */

export type DataState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'empty' }
  | { status: 'unmeasured'; reason: string }
  | { status: 'ready' };

export type DataStateStatus = DataState['status'];

export const LOADING_STATE: DataState = { status: 'loading' };
export const EMPTY_STATE: DataState = { status: 'empty' };
export const READY_STATE: DataState = { status: 'ready' };

export function errorState(message: string): DataState {
  return { status: 'error', message };
}

/** `reason` is required — this is the "awkward to skip" part of the contract. */
export function unmeasuredState(reason: string): DataState {
  return { status: 'unmeasured', reason };
}

export interface DeriveListDataStateInput<T> {
  /** True while the request that would populate `items` is in flight. */
  loading: boolean;
  /** A fetch/parse failure message. Takes priority over empty/unmeasured. */
  error?: string | null;
  /**
   * Non-empty when the data source itself cannot produce a value (no
   * writer, no agent on this node, a feature that was never wired up).
   * Distinct from `items` being empty: `items: []` from a source that
   * genuinely has zero rows is 'empty'; a source that structurally cannot
   * be read at all is 'unmeasured'.
   */
  unmeasuredReason?: string | null;
  items: T[] | null | undefined;
}

/**
 * Resolve a list-shaped fetch's DataState from its raw booleans/data, in one
 * documented priority order: loading beats everything else (this is what
 * retires the `/alerts` "All clear" bug — a page checking `!loading` before
 * reading `items` can never reach a conclusion before the fetch resolves),
 * then error (never silently degrade a failed fetch into "empty"), then
 * unmeasured, then empty, then ready.
 */
export function deriveListDataState<T>(input: DeriveListDataStateInput<T>): DataState {
  if (input.loading) return LOADING_STATE;
  if (input.error) return errorState(input.error);
  if (input.unmeasuredReason) return unmeasuredState(input.unmeasuredReason);
  if (!input.items || input.items.length === 0) return EMPTY_STATE;
  return READY_STATE;
}

/**
 * A minimal shape matching lib/measured-contract.ts's `Measured<T>` —
 * imported structurally (not by type import) so this module has no hard
 * dependency on measured-contract.ts and can be used against any
 * `{ measured: boolean, reason?: string }`-shaped value, including ad hoc
 * ones that predate that module.
 */
export interface MeasuredLike<T> {
  measured: boolean;
  value: T | null;
  reason?: string;
}

/**
 * Resolve a DataState from a single `Measured<T>` value (#883's
 * measured/unmeasured contract) plus the surrounding fetch's
 * loading/error state — the bridge issue #889 calls for between the shared
 * UI contract and the API-wide data contract.
 *
 * `isEmpty` decides whether a *measured* value counts as empty (e.g. an
 * array with zero rows); it is never consulted for an unmeasured value —
 * unmeasured always wins over empty, by construction.
 */
export function deriveMeasuredDataState<T>(
  loading: boolean,
  error: string | null | undefined,
  measured: MeasuredLike<T> | null | undefined,
  isEmpty: (value: T) => boolean
): DataState {
  if (loading) return LOADING_STATE;
  if (error) return errorState(error);
  if (!measured || !measured.measured) {
    return unmeasuredState(measured?.reason || 'No data source for this metric.');
  }
  return isEmpty(measured.value as T) ? EMPTY_STATE : READY_STATE;
}
