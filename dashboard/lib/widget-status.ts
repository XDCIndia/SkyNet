/**
 * Public widget status (#1167): a tiny fixed-shape projection of the public
 * status page payload plus an embeddable SVG / HTML badge. Only coarse status
 * enums and a timestamp leave this module — no node names, hosts, or detail.
 */
import type { PublicStatus, OverallStatus, StatusPagePayload } from '@/lib/status-page';

export interface WidgetStatus {
  status: OverallStatus;
  networks: Array<{ network: string; status: PublicStatus }>;
  updated_at: string;
}

export function toWidgetStatus(p: StatusPagePayload): WidgetStatus {
  return {
    status: p.overall,
    networks: p.networks.map((n) => ({ network: n.network, status: n.status })),
    updated_at: p.generatedAt,
  };
}

const LABEL: Record<PublicStatus, string> = {
  operational: 'operational',
  degraded_performance: 'degraded',
  partial_outage: 'partial outage',
  major_outage: 'major outage',
  unknown: 'unknown',
};

const COLOR: Record<PublicStatus, string> = {
  operational: '#2e7d32',
  degraded_performance: '#b26a00',
  partial_outage: '#c25b00',
  major_outage: '#c62828',
  unknown: '#616161',
};

/** Shields-style two-segment badge. Inputs are enum-derived, never user text. */
export function renderBadgeSvg(status: PublicStatus): string {
  const label = 'XDC network';
  const value = LABEL[status] ?? LABEL.unknown;
  const lw = 12 + label.length * 6;
  const vw = 12 + value.length * 6;
  const w = lw + vw;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${label}: ${value}">` +
    `<title>${label}: ${value}</title>` +
    `<rect width="${lw}" height="20" fill="#424242"/>` +
    `<rect x="${lw}" width="${vw}" height="20" fill="${COLOR[status] ?? COLOR.unknown}"/>` +
    `<g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle">` +
    `<text x="${lw / 2}" y="14">${label}</text><text x="${lw + vw / 2}" y="14">${value}</text></g></svg>`
  );
}

export function renderBadgeHtml(status: PublicStatus): string {
  const value = LABEL[status] ?? LABEL.unknown;
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>XDC network status</title>` +
    `<style>body{margin:0;font:12px Verdana,sans-serif}a{display:inline-block;padding:3px 8px;color:#fff;` +
    `text-decoration:none;background:${COLOR[status] ?? COLOR.unknown}}</style></head><body>` +
    `<a href="/status" target="_top">XDC network: ${value}</a></body></html>`
  );
}
