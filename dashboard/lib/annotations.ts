/**
 * Event annotations (change markers) shared types and helpers (#693).
 *
 * Annotations are timestamped events (releases, upgrades, config changes,
 * auto-remediation runs, incidents) stored in skynet.event_annotations and
 * served by /api/v1/annotations. Charts render them as vertical markers so
 * operators can correlate metric shifts with what changed.
 *
 * This module is pure (no DB, no React) so both the API client code and the
 * chart components can share it.
 */

export const ANNOTATION_TYPES = [
  'release',
  'upgrade',
  'config_change',
  'auto_remediation',
  'incident',
] as const;

export type AnnotationType = (typeof ANNOTATION_TYPES)[number];

/** Row shape returned by GET /api/v1/annotations. */
export interface EventAnnotation {
  id: number;
  network: string;
  annotation_type: AnnotationType;
  title: string;
  description: string | null;
  occurred_at: string;
  source: string;
  metadata: Record<string, unknown>;
  created_by: string | null;
  created_at: string;
}

/**
 * An annotation positioned on a chart x axis. `position` is a fraction in
 * [0, 1] so any chart (index-scaled or time-scaled) can place the marker.
 */
export interface ChartAnnotation {
  position: number;
  type: AnnotationType;
  title: string;
}

/** Per-type marker colors — theme CSS vars so dark/light mode invert. */
export const ANNOTATION_COLORS: Record<AnnotationType, string> = {
  release: 'var(--accent-blue)',
  upgrade: 'var(--purple)',
  config_change: 'var(--warning)',
  auto_remediation: 'var(--success)',
  incident: 'var(--critical)',
};

export const ANNOTATION_LABELS: Record<AnnotationType, string> = {
  release: 'Release',
  upgrade: 'Upgrade',
  config_change: 'Config change',
  auto_remediation: 'Auto-remediation',
  incident: 'Incident',
};

function isAnnotationType(value: string): value is AnnotationType {
  return (ANNOTATION_TYPES as readonly string[]).includes(value);
}

/**
 * Map timestamped annotations onto a chart window [startMs, endMs].
 * Annotations outside the window, with unparseable timestamps, or with an
 * unknown type are dropped. The rest are returned sorted by position.
 */
export function positionAnnotations(
  annotations: Array<{ occurredAt: string | number | Date; type: string; title: string }>,
  startMs: number,
  endMs: number
): ChartAnnotation[] {
  const span = endMs - startMs;
  if (!Number.isFinite(span) || span <= 0) return [];

  const positioned: ChartAnnotation[] = [];
  for (const annotation of annotations) {
    const ms = new Date(annotation.occurredAt).getTime();
    if (!Number.isFinite(ms) || ms < startMs || ms > endMs) continue;
    if (!isAnnotationType(annotation.type)) continue;
    positioned.push({
      position: (ms - startMs) / span,
      type: annotation.type,
      title: annotation.title,
    });
  }
  return positioned.sort((a, b) => a.position - b.position);
}
