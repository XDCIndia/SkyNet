/**
 * Unit tests for lib/snapshot-bootstrap.ts (#735)
 *
 * Covers the pure builders: script generation, bundle assembly (with and
 * without watchdog state), age computation, and endpoint resolution. The
 * DB-backed getSnapshotRegistry is exercised via the route test.
 */

import { describe, it, expect } from 'vitest';
import {
  buildBootstrapBundle,
  buildBootstrapScript,
  computeAgeSeconds,
  resolveSnapshotEndpoint,
  BOOTSTRAP_BUNDLE_VERSION,
} from '@/lib/snapshot-bootstrap';
import {
  DEFAULT_MAINNET_SNAPSHOT_URL,
  DEFAULT_APOTHEM_SNAPSHOT_URL,
  type SnapshotRow,
} from '@/lib/snapshot-watchdog';

const NOW = 1_800_000_000_000; // fixed evaluation instant for determinism
const HOUR_MS = 3600 * 1000;

const ENDPOINT = { name: 'mainnet', url: DEFAULT_MAINNET_SNAPSHOT_URL };

const WATCHDOG_ROW: SnapshotRow = {
  endpoint: 'mainnet',
  url: DEFAULT_MAINNET_SNAPSHOT_URL,
  reachable: true,
  last_modified_at: new Date(NOW - 12 * HOUR_MS).toISOString(),
  size_bytes: 100e9,
  previous_size_bytes: 100e9,
  status: 'ok',
  checked_at: new Date(NOW - 60_000).toISOString(),
  last_error: null,
};

describe('resolveSnapshotEndpoint', () => {
  it('resolves the configured networks by name', () => {
    expect(resolveSnapshotEndpoint('mainnet')).toEqual({
      name: 'mainnet',
      url: DEFAULT_MAINNET_SNAPSHOT_URL,
    });
    expect(resolveSnapshotEndpoint('apothem')).toEqual({
      name: 'apothem',
      url: DEFAULT_APOTHEM_SNAPSHOT_URL,
    });
  });

  it('is case-insensitive and trims whitespace', () => {
    expect(resolveSnapshotEndpoint(' Mainnet ')?.name).toBe('mainnet');
  });

  it('returns null for unknown networks', () => {
    expect(resolveSnapshotEndpoint('devnet')).toBeNull();
  });
});

describe('computeAgeSeconds', () => {
  it('returns the floored age for a past Last-Modified', () => {
    expect(computeAgeSeconds(new Date(NOW - 90_000).toISOString(), NOW)).toBe(90);
  });

  it('returns null when Last-Modified is missing', () => {
    expect(computeAgeSeconds(null, NOW)).toBeNull();
  });

  it('returns null for unparseable or future timestamps (clock skew)', () => {
    expect(computeAgeSeconds('not-a-date', NOW)).toBeNull();
    expect(computeAgeSeconds(new Date(NOW + 60_000).toISOString(), NOW)).toBeNull();
  });
});

describe('buildBootstrapScript', () => {
  it('embeds the network and snapshot URL in a strict-mode bash script', () => {
    const script = buildBootstrapScript({ network: 'mainnet', url: DEFAULT_MAINNET_SNAPSHOT_URL });
    expect(script).toContain('#!/usr/bin/env bash');
    expect(script).toContain('set -euo pipefail');
    expect(script).toContain(`NETWORK="mainnet"`);
    expect(script).toContain(`SNAPSHOT_URL="${DEFAULT_MAINNET_SNAPSHOT_URL}"`);
    expect(script).toContain('curl -fL --retry 3');
    expect(script).toContain('tar -xf');
    // Operator-overridable data directory survives template interpolation.
    expect(script).toContain('${XDC_DATADIR:-$HOME/.XDC/$NETWORK}');
  });
});

describe('buildBootstrapBundle', () => {
  it('maps watchdog state into the bundle snapshot section', () => {
    const bundle = buildBootstrapBundle({ endpoint: ENDPOINT, row: WATCHDOG_ROW, nowMs: NOW });
    expect(bundle.version).toBe(BOOTSTRAP_BUNDLE_VERSION);
    expect(bundle.network).toBe('mainnet');
    expect(bundle.generatedAt).toBe(new Date(NOW).toISOString());
    expect(bundle.snapshot.status).toBe('ok');
    expect(bundle.snapshot.url).toBe(DEFAULT_MAINNET_SNAPSHOT_URL);
    expect(bundle.snapshot.sizeBytes).toBe(100e9);
    expect(bundle.snapshot.ageSeconds).toBe(12 * 3600);
    expect(bundle.snapshot.lastModifiedAt).toBe(WATCHDOG_ROW.last_modified_at);
    expect(bundle.snapshot.checkedAt).toBe(WATCHDOG_ROW.checked_at);
    expect(bundle.script).toContain(DEFAULT_MAINNET_SNAPSHOT_URL);
    expect(bundle.steps.length).toBeGreaterThan(0);
  });

  it('still builds without watchdog state (first cycle / migration pending)', () => {
    const bundle = buildBootstrapBundle({ endpoint: ENDPOINT, row: null, nowMs: NOW });
    expect(bundle.snapshot.status).toBe('unknown');
    expect(bundle.snapshot.url).toBe(DEFAULT_MAINNET_SNAPSHOT_URL);
    expect(bundle.snapshot.sizeBytes).toBeNull();
    expect(bundle.snapshot.ageSeconds).toBeNull();
    expect(bundle.snapshot.lastModifiedAt).toBeNull();
    expect(bundle.script).toContain(DEFAULT_MAINNET_SNAPSHOT_URL);
  });
});
