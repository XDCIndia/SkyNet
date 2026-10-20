/**
 * Operator-editable alert message templates (#1166).
 *
 * Plain string substitution of a fixed placeholder set: no eval, no template
 * engine. Values are escaped for the target channel; the operator-authored
 * template text itself is left as written (so a Telegram/email template can
 * carry its own <b>...</b>).
 *
 * Resolution order (see lib/db/queries/alert-channel-ops.ts): rule override,
 * then channel template, then the built-in text -- which is simply the
 * pre-existing formatter, so "no template" means "unchanged output".
 */

export const TEMPLATE_PLACEHOLDERS = [
  'node',
  'severity',
  'value',
  'threshold',
  'runbook_url',
  'dashboard_url',
] as const;
export type TemplatePlaceholder = (typeof TEMPLATE_PLACEHOLDERS)[number];

export const TEMPLATE_MAX_LENGTH = 2000;

export type TemplateVars = Partial<Record<TemplatePlaceholder, string | number | null | undefined>>;

/** html: Telegram + email; slack: mrkdwn; discord: mass-mention neutralised; json: JSON string body; plain: as-is. */
export type EscapeKind = 'html' | 'slack' | 'discord' | 'json' | 'plain';

/** Channel type -> escaping applied to substituted values. */
export function escapeKindForChannel(channelType: string): EscapeKind {
  switch (channelType) {
    case 'telegram':
    case 'email':
      return 'html';
    case 'slack':
      return 'slack';
    case 'discord':
      return 'discord';
    case 'webhook':
      return 'json';
    default:
      return 'plain';
  }
}

function escapeValue(value: string, kind: EscapeKind): string {
  switch (kind) {
    case 'html':
    case 'slack':
      // Same three characters matter for Telegram HTML, email HTML and Slack mrkdwn.
      return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    case 'discord':
      return value.replace(/@(everyone|here)/gi, '@​$1');
    case 'json':
      return JSON.stringify(value).slice(1, -1);
    default:
      return value;
  }
}

const PLACEHOLDER_RE = /\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g;

/** Returns an error string, or null when the template is acceptable to save. */
export function validateTemplate(body: unknown): string | null {
  if (typeof body !== 'string') return 'template must be a string';
  if (body.length > TEMPLATE_MAX_LENGTH) {
    return `template must be at most ${TEMPLATE_MAX_LENGTH} characters`;
  }
  const unknown = new Set<string>();
  for (const m of body.matchAll(PLACEHOLDER_RE)) {
    const name = m[1] ?? '';
    if (!(TEMPLATE_PLACEHOLDERS as readonly string[]).includes(name)) unknown.add(name);
  }
  if (unknown.size > 0) {
    return `unknown placeholder(s): ${[...unknown].map((u) => `{${u}}`).join(', ')}`;
  }
  return null;
}

/**
 * Substitute placeholders. Missing values render as an empty string. Single
 * pass over the template, so a value containing "{node}" is never re-expanded.
 */
export function renderTemplate(body: string, vars: TemplateVars, kind: EscapeKind): string {
  return body.replace(PLACEHOLDER_RE, (whole, name: string) => {
    if (!(TEMPLATE_PLACEHOLDERS as readonly string[]).includes(name)) return whole;
    const v = vars[name as TemplatePlaceholder];
    return v == null ? '' : escapeValue(String(v), kind);
  });
}

/** Sample data for the preview route. */
export const SAMPLE_TEMPLATE_VARS: Required<Record<TemplatePlaceholder, string>> = {
  node: 'xdc-node-01',
  severity: 'critical',
  value: '97',
  threshold: '90',
  runbook_url: 'https://example.com/runbooks#disk-full',
  dashboard_url: 'https://example.com/nodes/xdc-node-01',
};
