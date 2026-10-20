/**
 * Runbook links for alert notifications (#1172).
 *
 * A rule's own runbook_url wins; otherwise the condition type maps to an
 * anchor in docs/INCIDENT-RUNBOOK.md (base overridable with
 * ALERT_RUNBOOK_DOCS_URL). Condition types without a default get no link.
 */

const DEFAULT_DOCS_URL = 'https://github.com/XDCIndia/SkyNet/blob/main/docs/INCIDENT-RUNBOOK.md';

/** Heading anchors in docs/INCIDENT-RUNBOOK.md. */
const RUNBOOK_ANCHORS: Record<string, string> = {
  sync_stall: '1-sync-stall',
  sync_behind: '1-sync-stall',
  stall_risk: '1-sync-stall',
  peer_count: '2-peer-loss',
  block_divergence: '3-consensus-divergence',
  memory_usage: '4-out-of-memory-oom',
  disk_usage: '5-disk-full',
  node_offline: '6-container-crash--restart-loop',
};

/** http(s)-only URL check, used at save time and again at send time. */
export function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function defaultRunbookUrl(conditionType?: string | null): string | undefined {
  const anchor = conditionType ? RUNBOOK_ANCHORS[conditionType] : undefined;
  if (!anchor) return undefined;
  const base = process.env.ALERT_RUNBOOK_DOCS_URL || DEFAULT_DOCS_URL;
  return isHttpUrl(base) ? `${base}#${anchor}` : undefined;
}

/** Rule override (if a valid http(s) URL), else the per-condition default. */
export function resolveRunbookUrl(
  ruleRunbookUrl: string | null | undefined,
  conditionType?: string | null
): string | undefined {
  if (isHttpUrl(ruleRunbookUrl)) return ruleRunbookUrl;
  return defaultRunbookUrl(conditionType);
}
