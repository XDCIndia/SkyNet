/**
 * Map auto-collapse — pure helpers (#913 phase 4).
 *
 * StatsNodeMap renders a full world map (echarts + a fetched world.json)
 * even when every node on the selected chain sits at one location — the
 * common case on private chains, where the whole fleet is one operator's
 * datacenter. A map with a single pin is pure vertical cost: the chart, its
 * asset fetch, and the canvas render all cost something to show one point.
 *
 * This project's vitest runs in 'node' (no jsdom), so the actual "how many
 * distinct locations" decision is a pure, directly-testable function here —
 * same precedent as stats-row.ts / stats-underperformance.ts / xdpos-panel.ts
 * — and the component (StatsNodeMap.tsx) only wires it to a render branch.
 */

export interface GeoNode {
  lat: number | null;
  lng: number | null;
}

export interface LocationSpread {
  /** Distinct (lat,lng) pairs among nodes that report BOTH coordinates. */
  distinctLocations: number;
  /** One representative (lat,lng) when distinctLocations === 1, else null. */
  singleLocation: { lat: number; lng: number } | null;
  /** Nodes missing lat and/or lng — excluded from distinctLocations entirely. */
  nodesWithoutLocation: number;
  /** Nodes with both lat and lng present. */
  nodesWithLocation: number;
  totalNodes: number;
}

/**
 * Compute how many distinct real locations a node set covers.
 *
 * Nodes missing lat or lng are counted in `nodesWithoutLocation` and
 * deliberately EXCLUDED from the distinct-location set — two nodes that
 * both fail to report a location are not "the same location" as each
 * other, so they must never be silently merged into one shared bucket
 * (that would be exactly the "absent data rendered as a confident value"
 * defect this epic exists to retire: two unknowns are not one known point).
 */
export function computeLocationSpread(nodes: readonly GeoNode[]): LocationSpread {
  const distinct = new Map<string, { lat: number; lng: number }>();
  let nodesWithoutLocation = 0;

  for (const n of nodes) {
    if (n.lat == null || n.lng == null) {
      nodesWithoutLocation += 1;
      continue;
    }
    const key = `${n.lat},${n.lng}`;
    if (!distinct.has(key)) distinct.set(key, { lat: n.lat, lng: n.lng });
  }

  const nodesWithLocation = nodes.length - nodesWithoutLocation;
  const singleLocation = distinct.size === 1 ? [...distinct.values()][0]! : null;

  return {
    distinctLocations: distinct.size,
    singleLocation,
    nodesWithoutLocation,
    nodesWithLocation,
    totalNodes: nodes.length,
  };
}

/**
 * Auto-collapse threshold: a map with <= 1 distinct real location is pure
 * vertical cost. This is deliberately NOT "0 or 1" spelled out as a special
 * case — a chain with zero geo-located nodes also has nothing worth a map
 * (every node would be an unrendered point), so it collapses too, with its
 * own distinct copy (see the component) rather than being conflated with
 * the single-location case.
 */
export function shouldCollapseMap(spread: LocationSpread): boolean {
  return spread.distinctLocations <= 1;
}
