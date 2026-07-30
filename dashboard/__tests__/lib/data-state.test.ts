/**
 * Unit tests for the shared DataState contract (#889, refs #883).
 *
 * These cover the pure decision logic — deriveListDataState /
 * deriveMeasuredDataState — independent of rendering, the same split as
 * lib/stats-freshness.ts's nodeRowKey / lib/theme-cycle.ts's getNextTheme.
 * Rendering itself is covered in __tests__/components/ui/DataState.test.tsx.
 */
import { describe, it, expect } from 'vitest';
import {
  deriveListDataState,
  deriveMeasuredDataState,
  unmeasuredState,
  errorState,
  LOADING_STATE,
  EMPTY_STATE,
  READY_STATE,
} from '@/lib/data-state';

describe('unmeasuredState / errorState', () => {
  it('unmeasuredState always carries the reason it was given', () => {
    expect(unmeasuredState('no writer')).toEqual({ status: 'unmeasured', reason: 'no writer' });
  });

  it('errorState always carries the message it was given', () => {
    expect(errorState('network error')).toEqual({ status: 'error', message: 'network error' });
  });
});

describe('deriveListDataState', () => {
  it('is loading regardless of items/error/unmeasuredReason (the /alerts bug this retires)', () => {
    // The exact shape of the bug: an empty-array default plus loading=true
    // must never resolve to 'empty' (which is what "All clear" rendered from).
    expect(deriveListDataState({ loading: true, items: [] })).toEqual(LOADING_STATE);
    expect(
      deriveListDataState({ loading: true, items: [], error: 'boom', unmeasuredReason: 'no agent' })
    ).toEqual(LOADING_STATE);
  });

  it('is error when a fetch failed, even if items happens to be empty (not swallowed into empty)', () => {
    expect(deriveListDataState({ loading: false, error: 'Network error', items: [] })).toEqual(
      errorState('Network error')
    );
  });

  it('error takes priority over unmeasuredReason', () => {
    expect(
      deriveListDataState({ loading: false, error: 'boom', unmeasuredReason: 'no writer', items: null })
    ).toEqual(errorState('boom'));
  });

  it('is unmeasured when a reason is given, even if items is a non-empty array', () => {
    // unmeasuredReason models "no data source at all" (e.g. a peer node with
    // no agent) — it must win over whatever stale/default items happens to
    // hold, so a caller can never accidentally render real-looking rows for
    // an unmeasured source.
    expect(
      deriveListDataState({ loading: false, unmeasuredReason: 'no agent on this node', items: [1, 2, 3] })
    ).toEqual(unmeasuredState('no agent on this node'));
  });

  it('is empty when items is null, undefined, or []', () => {
    expect(deriveListDataState({ loading: false, items: [] })).toEqual(EMPTY_STATE);
    expect(deriveListDataState({ loading: false, items: null })).toEqual(EMPTY_STATE);
    expect(deriveListDataState({ loading: false, items: undefined })).toEqual(EMPTY_STATE);
  });

  it('is ready when items has at least one row and nothing else applies', () => {
    expect(deriveListDataState({ loading: false, items: [{ id: 1 }] })).toEqual(READY_STATE);
  });
});

describe('deriveMeasuredDataState', () => {
  const isEmptyArray = (v: unknown[]) => v.length === 0;

  it('loading beats a measured value', () => {
    expect(
      deriveMeasuredDataState(true, null, { measured: true, value: [1, 2] }, isEmptyArray)
    ).toEqual(LOADING_STATE);
  });

  it('error beats a measured value', () => {
    expect(
      deriveMeasuredDataState(false, 'fetch failed', { measured: true, value: [1] }, isEmptyArray)
    ).toEqual(errorState('fetch failed'));
  });

  it('measured: false always resolves to unmeasured, carrying the reason', () => {
    expect(
      deriveMeasuredDataState(
        false,
        null,
        { measured: false, value: null, reason: 'no writer (table has never been populated)' },
        isEmptyArray
      )
    ).toEqual(unmeasuredState('no writer (table has never been populated)'));
  });

  it('a missing measured value (null/undefined) is unmeasured with a fallback reason, never ready/empty', () => {
    expect(deriveMeasuredDataState(false, null, null, isEmptyArray)).toEqual(
      unmeasuredState('No data source for this metric.')
    );
    expect(deriveMeasuredDataState(false, null, undefined, isEmptyArray)).toEqual(
      unmeasuredState('No data source for this metric.')
    );
  });

  it('measured: true with an empty value is empty, not unmeasured', () => {
    expect(
      deriveMeasuredDataState(false, null, { measured: true, value: [] }, isEmptyArray)
    ).toEqual(EMPTY_STATE);
  });

  it('measured: true with a non-empty value is ready', () => {
    expect(
      deriveMeasuredDataState(false, null, { measured: true, value: [1] }, isEmptyArray)
    ).toEqual(READY_STATE);
  });
});
