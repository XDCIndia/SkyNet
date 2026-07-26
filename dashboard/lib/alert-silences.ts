/**
 * XDC SkyNet — Alert Silences (Issue #496)
 *
 * Matcher evaluation + active-window logic for skynet.alert_silences, plus
 * the inhibition rule ("node down" suppresses downstream peer_drop /
 * sync_stall for the same node). Consumed by the canonical engine
 * (lib/alert-engine.ts) before any alert row is inserted or broadcast.
 *
 * Pure functions (matchesSilence / isSilenceActive / matchesAnySilence) are
 * DB-free so they can be unit-tested without a database.
 */

/** Label names a silence matcher may constrain. */
export const SILENCE_MATCHER_NAMES = ['node_id', 'severity', 'type', 'fingerprint'] as const;
export type SilenceMatcherName = (typeof SILENCE_MATCHER_NAMES)[number];

export interface SilenceMatcher {
  name: SilenceMatcherName;
  value: string;
  is_regex?: boolean;
}

/** Labels attached to an alert candidate, matched against silence matchers. */
export interface AlertLabels {
  node_id?: string;
  severity?: string;
  type?: string;
  fingerprint?: string;
}

export interface AlertSilence {
  id: number;
  matchers: SilenceMatcher[];
  starts_at: Date | string;
  ends_at: Date | string;
  reason: string;
  created_by: string;
}

/** Compile a matcher value to a RegExp; returns null when invalid. */
function compileMatcher(matcher: SilenceMatcher): RegExp | null {
  try {
    return matcher.is_regex
      ? new RegExp(matcher.value)
      : new RegExp(`^${escapeRegExp(matcher.value)}$`);
  } catch {
    return null; // invalid regex never matches (validated at creation time)
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Alertmanager-style AND semantics: a silence matches when EVERY matcher
 * matches the corresponding alert label. An empty matcher list matches
 * nothing (a silence must constrain at least one label).
 */
export function matchesSilence(matchers: SilenceMatcher[], labels: AlertLabels): boolean {
  if (!Array.isArray(matchers) || matchers.length === 0) return false;

  return matchers.every((matcher) => {
    const labelValue = labels[matcher.name];
    if (labelValue === undefined || labelValue === null) return false;
    const re = compileMatcher(matcher);
    return re !== null && re.test(labelValue);
  });
}

/** A silence is active within [starts_at, ends_at) — expired rows never match. */
export function isSilenceActive(
  silence: Pick<AlertSilence, 'starts_at' | 'ends_at'>,
  now: Date = new Date()
): boolean {
  const starts = new Date(silence.starts_at).getTime();
  const ends = new Date(silence.ends_at).getTime();
  const t = now.getTime();
  return starts <= t && t < ends;
}

/** First active silence matching the labels, or null. */
export function matchesAnySilence(
  silences: AlertSilence[],
  labels: AlertLabels,
  now: Date = new Date()
): AlertSilence | null {
  for (const silence of silences) {
    if (isSilenceActive(silence, now) && matchesSilence(silence.matchers, labels)) {
      return silence;
    }
  }
  return null;
}

/**
 * DB lookup: returns the active silence suppressing this alert candidate,
 * or null. Only silences that could still be active are fetched; the exact
 * matcher evaluation happens in JS so semantics stay identical to the
 * unit-tested pure functions.
 *
 * Degrades open: if the silences table is missing (migration not applied)
 * the alert is NOT suppressed — alerting must fail loud, not silent.
 */
export async function findMatchingActiveSilence(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  labels: AlertLabels
): Promise<AlertSilence | null> {
  const result = await client.query(
    `SELECT id, matchers, starts_at, ends_at, reason, created_by
     FROM skynet.alert_silences
     WHERE ends_at > NOW() AND starts_at <= NOW()`
  );
  return matchesAnySilence(result.rows as AlertSilence[], labels);
}

/**
 * Inhibition (Issue #496): a firing node_down / node_offline alert for a
 * node inhibits that node's downstream peer_drop and sync_stall alerts —
 * they are near-certain consequences of the outage, not new signal.
 * `client` is the alert engine's transaction client.
 */
export const INHIBITED_BY_NODE_DOWN = ['peer_drop', 'sync_stall'] as const;
export const NODE_DOWN_TYPES = ['node_down', 'node_offline'] as const;

export async function isInhibitedByNodeDown(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  ruleType: string,
  nodeId: string
): Promise<boolean> {
  if (!(INHIBITED_BY_NODE_DOWN as readonly string[]).includes(ruleType)) return false;

  const result = await client.query(
    `SELECT 1 FROM skynet.alerts
     WHERE node_id = $1
       AND rule_type = ANY($2)
       AND status = 'active'
     LIMIT 1`,
    [nodeId, [...NODE_DOWN_TYPES]]
  );
  return result.rows.length > 0;
}
