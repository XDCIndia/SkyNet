/**
 * Unit tests for the shared DataState component (#889, refs #883).
 *
 * No jsdom in this project (vitest runs in `node`) — these render with
 * react-dom/server's renderToStaticMarkup, the same pattern already used by
 * __tests__/components/ui/ErrorState.test.tsx and
 * __tests__/components/fleet/NodeComparison.test.tsx.
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DataState } from '@/components/ui/DataState';
import { LOADING_STATE, EMPTY_STATE, READY_STATE, errorState, unmeasuredState } from '@/lib/data-state';

describe('DataState', () => {
  it('renders loading content and never the ready children (the /alerts "All clear before fetch" bug)', () => {
    const html = renderToStaticMarkup(
      <DataState state={LOADING_STATE} empty={{ title: 'All clear — no active alerts' }}>
        <div>REAL DATA: 3 alerts</div>
      </DataState>
    );
    expect(html).not.toContain('REAL DATA');
    expect(html).not.toContain('All clear');
    // Loading is announced for assistive tech, not just visually distinct.
    expect(html).toMatch(/Loading/);
  });

  it('renders the error branch with the message and a retry button, not the ready children', () => {
    const onRetry = vi.fn();
    const html = renderToStaticMarkup(
      <DataState state={errorState('Could not reach the KYC governance service.')} onRetry={onRetry}>
        <div>REAL DATA</div>
      </DataState>
    );
    expect(html).not.toContain('REAL DATA');
    expect(html).toContain('Could not reach the KYC governance service.');
    expect(html).toContain('Retry');
    expect(html).toContain('role="alert"');
  });

  it('renders the empty branch distinctly from error and unmeasured', () => {
    const html = renderToStaticMarkup(
      <DataState state={EMPTY_STATE} empty={{ title: 'No active alerts', description: 'All quiet.' }}>
        <div>REAL DATA</div>
      </DataState>
    );
    expect(html).not.toContain('REAL DATA');
    expect(html).toContain('No active alerts');
    expect(html).not.toContain('Unmeasured');
    expect(html).not.toContain('role="alert"');
  });

  it('renders the unmeasured branch with the required reason and an "Unmeasured" text badge (not colour alone)', () => {
    const html = renderToStaticMarkup(
      <DataState
        state={unmeasuredState('This node is an ethstats-discovered peer with no SkyNet agent.')}
      >
        <div>0</div>
      </DataState>
    );
    // The whole point: an unmeasured metric can never render as the "0" the
    // caller passed as children.
    expect(html).not.toContain('>0<');
    expect(html).toContain('Unmeasured');
    expect(html).toContain('This node is an ethstats-discovered peer with no SkyNet agent.');
    expect(html).toContain('role="status"');
  });

  it('renders children only for the ready state', () => {
    const html = renderToStaticMarkup(
      <DataState state={READY_STATE}>
        <div>REAL DATA: 3 alerts</div>
      </DataState>
    );
    expect(html).toContain('REAL DATA: 3 alerts');
  });

  it('loading, error, empty, and unmeasured each render visibly distinct markup', () => {
    const variants = [
      LOADING_STATE,
      errorState('failed'),
      EMPTY_STATE,
      unmeasuredState('no writer'),
    ] as const;

    const rendered = variants.map((state) =>
      renderToStaticMarkup(
        <DataState state={state} empty={{ title: 'Empty title' }}>
          <div>ready</div>
        </DataState>
      )
    );

    // Pairwise distinct — no two states produce identical markup.
    for (let i = 0; i < rendered.length; i++) {
      for (let j = i + 1; j < rendered.length; j++) {
        expect(rendered[i]).not.toBe(rendered[j]);
      }
    }
  });
});
