/**
 * Tests for lib/stats-map.ts — the #913 phase 4 map auto-collapse logic.
 */
import { describe, it, expect } from 'vitest';
import { computeLocationSpread, shouldCollapseMap, type GeoNode } from '@/lib/stats-map';

describe('computeLocationSpread', () => {
  it('counts one distinct location when every node shares the same lat/lng', () => {
    const nodes: GeoNode[] = [
      { lat: 1.35, lng: 103.8 },
      { lat: 1.35, lng: 103.8 },
      { lat: 1.35, lng: 103.8 },
    ];
    const spread = computeLocationSpread(nodes);
    expect(spread.distinctLocations).toBe(1);
    expect(spread.singleLocation).toEqual({ lat: 1.35, lng: 103.8 });
    expect(spread.nodesWithLocation).toBe(3);
    expect(spread.nodesWithoutLocation).toBe(0);
  });

  it('counts multiple distinct locations when nodes are actually spread out', () => {
    const nodes: GeoNode[] = [
      { lat: 1.35, lng: 103.8 },
      { lat: 40.7, lng: -74.0 },
      { lat: 51.5, lng: -0.1 },
    ];
    const spread = computeLocationSpread(nodes);
    expect(spread.distinctLocations).toBe(3);
    expect(spread.singleLocation).toBeNull();
  });

  it('excludes nodes missing lat or lng from the distinct-location set entirely', () => {
    const nodes: GeoNode[] = [
      { lat: 1.35, lng: 103.8 },
      { lat: null, lng: null },
      { lat: null, lng: 103.8 },
      { lat: 1.35, lng: null },
    ];
    const spread = computeLocationSpread(nodes);
    expect(spread.distinctLocations).toBe(1);
    expect(spread.nodesWithLocation).toBe(1);
    expect(spread.nodesWithoutLocation).toBe(3);
  });

  it('never merges two unknown-location nodes into one shared bucket', () => {
    // Two nodes both missing coordinates must not count as "the same
    // location as each other" — that would be exactly the "absent data
    // treated as a confident value" defect this epic exists to retire.
    const nodes: GeoNode[] = [
      { lat: null, lng: null },
      { lat: null, lng: null },
    ];
    const spread = computeLocationSpread(nodes);
    expect(spread.distinctLocations).toBe(0);
    expect(spread.singleLocation).toBeNull();
    expect(spread.nodesWithoutLocation).toBe(2);
  });

  it('handles an empty node list', () => {
    const spread = computeLocationSpread([]);
    expect(spread.distinctLocations).toBe(0);
    expect(spread.nodesWithLocation).toBe(0);
    expect(spread.nodesWithoutLocation).toBe(0);
    expect(spread.totalNodes).toBe(0);
  });

  it('treats distinct (lat,lng) pairs precisely — same country/city label but different coordinates counts as 2', () => {
    const nodes: GeoNode[] = [
      { lat: 40.7128, lng: -74.006 },
      { lat: 40.73, lng: -73.99 },
    ];
    const spread = computeLocationSpread(nodes);
    expect(spread.distinctLocations).toBe(2);
  });
});

describe('shouldCollapseMap', () => {
  it('collapses when there is exactly one distinct location', () => {
    expect(shouldCollapseMap(computeLocationSpread([{ lat: 1, lng: 1 }, { lat: 1, lng: 1 }]))).toBe(true);
  });

  it('collapses when there are zero distinct locations (no node reports coordinates)', () => {
    expect(shouldCollapseMap(computeLocationSpread([{ lat: null, lng: null }]))).toBe(true);
    expect(shouldCollapseMap(computeLocationSpread([]))).toBe(true);
  });

  it('does not collapse when there are two or more distinct locations', () => {
    expect(
      shouldCollapseMap(computeLocationSpread([{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }]))
    ).toBe(false);
  });
});
