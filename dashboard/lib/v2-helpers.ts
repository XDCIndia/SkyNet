// Shared UI helpers for v2 dashboard pages.
// Centralized here (issue #396) to avoid duplicate definitions across pages.

export function timeAgo(ts: string): string {
  const diff = Date.now() - new Date(ts).getTime();
  const s = Math.floor(diff / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d > 0) return `${d}d ago`;
  if (h > 0) return `${h}h ago`;
  if (m > 0) return `${m}m ago`;
  return `${s}s ago`;
}

export function clientColor(c: string): string {
  const lc = (c || '').toLowerCase();
  if (lc.includes('geth')) return '#0A84FF';
  if (lc.includes('erigon')) return '#FF9F0A';
  if (lc.includes('nethermind')) return '#BF5AF2';
  if (lc.includes('reth')) return '#30D158';
  return 'rgba(255,255,255,0.4)';
}

export function statusColor(s: string): string {
  if (s === 'healthy') return '#30D158';
  if (s === 'syncing') return '#0AD4FF';
  if (s === 'degraded') return '#FF9F0A';
  return '#FF453A';
}

export function resourceColor(v: number): string {
  if (v < 50) return '#30D158';
  if (v < 80) return '#FF9F0A';
  return '#FF453A';
}

export function severityColor(s: string): string {
  if (s === 'critical') return '#FF453A';
  if (s === 'high') return '#FF6B35';
  if (s === 'medium' || s === 'warning') return '#FF9F0A';
  if (s === 'low') return '#30D158';
  return '#0A84FF';
}

/**
 * Maps a caught fetch failure to a user-facing message (#379).
 * Lives here rather than in the pages because Next.js forbids non-page
 * exports from app router page files.
 */
export function fetchErrorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/**
 * Trigger a static-nodes.json download for the given enodes (#402).
 * The generated Blob URL is revoked after the download is triggered so
 * repeated downloads do not leak browser memory.
 */
// Unique, sanitized SVG gradient id per sparkline instance so multiple charts
// rendered on the same page never collide (#405).
export function sparklineGradientId(color: string, uniqueId: string): string {
  return `sp${color.replace(/[^a-z0-9]/gi, "")}${uniqueId.replace(/[^a-z0-9]/gi, "")}`;
}

export function downloadStaticNodesJson(enodes: string[]) {
  const blob = new Blob([JSON.stringify(enodes, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'static-nodes.json';
  a.click();
  URL.revokeObjectURL(url);
}
