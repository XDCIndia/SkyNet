/**
 * New XDC client release detection + operator alert — Issue #1150.
 *
 * Polls the GitHub releases API for each tracked client repo, stores the latest
 * stable tag in skynet.client_releases (migration 276) and raises ONE operator
 * alert per new release through the shared delivery stage (alert-delivery),
 * with the number of fleet nodes still behind it. The first observation of a
 * client is a silent baseline. Drafts and prereleases are ignored; a failed
 * fetch keeps the stored row; HTTP 403/429 stops the cycle (retry next tick).
 *
 * Config: CLIENT_RELEASE_REPOS (JSON {client: "owner/repo"} overriding the
 * defaults), GITHUB_TOKEN (optional, raises the rate limit). The job is
 * default-off: JOB_CLIENT_RELEASES_ENABLED=true (services/background-jobs.ts).
 */

import { query, queryAll } from '@/lib/db';
import { logger } from '@/lib/logger';
import { parseClient } from '@/lib/clients';
import { compareVersions, releasesBehind } from '@/lib/client-adoption';
import { getFleetClientVersions, type NodeClientRow } from '@/lib/client-cve-monitor';

/** client key (lib/clients parseClient key) -> GitHub repo. */
export const DEFAULT_CLIENT_RELEASE_REPOS: Record<string, string> = {
  xdc: 'XinFinOrg/XDPoSChain',
  geth: 'XDCIndia/go-ethereum', // GP5 fork
  erigon: 'XDCIndia/erigon-xdc',
  reth: 'XDCIndia/reth',
  // besu / nethermind publish no public releases; add via CLIENT_RELEASE_REPOS.
};

export const GITHUB_FETCH_TIMEOUT_MS = 10_000;

const REPO_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]*[A-Za-z0-9_-]$/;

export function getClientReleaseRepos(env: string | undefined = process.env.CLIENT_RELEASE_REPOS): Record<string, string> {
  if (!env) return DEFAULT_CLIENT_RELEASE_REPOS;
  try {
    const parsed = JSON.parse(env) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return DEFAULT_CLIENT_RELEASE_REPOS;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && REPO_RE.test(v)) out[k.toLowerCase()] = v;
    }
    return Object.keys(out).length > 0 ? out : DEFAULT_CLIENT_RELEASE_REPOS;
  } catch {
    return DEFAULT_CLIENT_RELEASE_REPOS;
  }
}

export type ReleaseFetchResult =
  | { kind: 'release'; tag: string; publishedAt: string | null; etag: string | null }
  | { kind: 'not_modified' }
  | { kind: 'skipped' } // draft, prerelease or no release yet
  | { kind: 'rate_limited' }
  | { kind: 'error'; message: string };

/** GET /repos/{repo}/releases/latest (excludes drafts/prereleases; flags re-checked defensively). */
export async function fetchLatestRelease(
  repo: string,
  opts: { etag?: string | null; token?: string; fetchImpl?: typeof fetch } = {},
): Promise<ReleaseFetchResult> {
  if (!REPO_RE.test(repo)) return { kind: 'error', message: 'invalid repo' };
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': 'skynet-release-watch' };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.etag) headers['If-None-Match'] = opts.etag;
  try {
    const res = await (opts.fetchImpl ?? fetch)(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers,
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
    });
    if (res.status === 304) return { kind: 'not_modified' };
    if (res.status === 403 || res.status === 429) return { kind: 'rate_limited' };
    if (res.status === 404) return { kind: 'skipped' };
    if (!res.ok) return { kind: 'error', message: `HTTP ${res.status}` };
    const body = (await res.json()) as { tag_name?: string; draft?: boolean; prerelease?: boolean; published_at?: string };
    if (!body.tag_name || body.draft || body.prerelease) return { kind: 'skipped' };
    return { kind: 'release', tag: body.tag_name, publishedAt: body.published_at ?? null, etag: res.headers.get('etag') };
  } catch (err: any) {
    return { kind: 'error', message: err?.message ?? String(err) };
  }
}

/** Nodes of `clientKey` whose parseable version is below `tag`; unknown versions are never behind. */
export function countNodesBehind(nodes: readonly NodeClientRow[], clientKey: string, tag: string): number {
  let n = 0;
  for (const node of nodes) {
    const parsed = parseClient(node.client_version, node.client_type);
    if (parsed.key !== clientKey) continue;
    const cmp = compareVersions(parsed.version, tag);
    if (cmp !== null && cmp < 0) n++;
  }
  return n;
}

/** client key -> latest stored release tag; empty when the table is missing/unreadable. */
export async function getLatestReleaseTags(): Promise<Map<string, string>> {
  try {
    const rows = await queryAll<{ client: string; latest_tag: string }>('SELECT client, latest_tag FROM skynet.client_releases');
    return new Map(rows.map((r) => [r.client, r.latest_tag]));
  } catch {
    return new Map();
  }
}

/** releasesBehind for one node row; null when the client has no stored release or the version is unmeasured. */
export function nodeReleasesBehind(
  node: { client_version?: string | null; client_type?: string | null },
  tags: ReadonlyMap<string, string>,
): number | null {
  const parsed = parseClient(node.client_version, node.client_type);
  return releasesBehind(parsed.version, tags.get(parsed.key));
}

/** #1150 client_outdated: nodes at least `threshold` (default 1) releases behind. Unmeasured never fires. */
export function evaluateClientOutdated(
  nodes: readonly NodeClientRow[],
  tags: ReadonlyMap<string, string>,
  threshold: number,
): Array<{ node: NodeClientRow; behind: number; tag: string }> {
  const min = Math.max(1, threshold || 1);
  const out: Array<{ node: NodeClientRow; behind: number; tag: string }> = [];
  for (const node of nodes) {
    const behind = nodeReleasesBehind(node, tags);
    if (behind !== null && behind >= min) out.push({ node, behind, tag: tags.get(parseClient(node.client_version, node.client_type).key)! });
  }
  return out;
}

interface StoredRelease {
  client: string;
  latest_tag: string;
  etag: string | null;
  notified_tag: string | null;
}

export interface ReleaseCheckSummary {
  checked: number;
  updated: number;
  alerted: number;
  stoppedByRateLimit: boolean;
}

export async function runClientReleaseCheck(
  opts: { fetchImpl?: typeof fetch; token?: string } = {},
): Promise<ReleaseCheckSummary> {
  const summary: ReleaseCheckSummary = { checked: 0, updated: 0, alerted: 0, stoppedByRateLimit: false };
  const repos = getClientReleaseRepos();
  const stored = new Map<string, StoredRelease>(
    (await queryAll<StoredRelease>('SELECT client, latest_tag, etag, notified_tag FROM skynet.client_releases')).map((r) => [r.client, r]),
  );
  const token = opts.token ?? process.env.GITHUB_TOKEN;

  for (const [client, repo] of Object.entries(repos)) {
    summary.checked++;
    const prev = stored.get(client);
    const res = await fetchLatestRelease(repo, { etag: prev?.etag, token, fetchImpl: opts.fetchImpl });
    if (res.kind === 'rate_limited') {
      summary.stoppedByRateLimit = true;
      logger.warn('[ClientReleases] GitHub rate limit hit; retrying next tick', { repo });
      break;
    }
    if (res.kind === 'error') {
      logger.warn('[ClientReleases] fetch failed; keeping stored release', { repo, message: res.message });
      continue;
    }
    if (res.kind !== 'release') {
      if (res.kind === 'not_modified') await query('UPDATE skynet.client_releases SET checked_at = NOW() WHERE client = $1', [client]);
      continue;
    }

    const isNew = !prev || prev.latest_tag !== res.tag;
    // First observation is a silent baseline; later releases alert once.
    const notified = prev ? prev.notified_tag : res.tag;
    await query(
      `INSERT INTO skynet.client_releases (client, repo, latest_tag, published_at, prerelease, etag, notified_tag, checked_at)
       VALUES ($1, $2, $3, $4, false, $5, $6, NOW())
       ON CONFLICT (client) DO UPDATE SET repo = EXCLUDED.repo, latest_tag = EXCLUDED.latest_tag,
         published_at = EXCLUDED.published_at, prerelease = false, etag = EXCLUDED.etag, checked_at = NOW()`,
      [client, repo, res.tag, res.publishedAt, res.etag, notified],
    );
    if (isNew) summary.updated++;

    if (notified === res.tag) continue; // already notified for this release
    if (await alertNewRelease(client, repo, res.tag, res.publishedAt)) {
      summary.alerted++;
      await query('UPDATE skynet.client_releases SET notified_tag = $2 WHERE client = $1', [client, res.tag]);
    }
  }
  return summary;
}

async function alertNewRelease(client: string, repo: string, tag: string, publishedAt: string | null): Promise<boolean> {
  let behind = 0;
  try {
    behind = countNodesBehind(await getFleetClientVersions(), client, tag);
  } catch (err: any) {
    logger.warn('[ClientReleases] could not read fleet versions', { message: err?.message });
  }
  try {
    const { deliverAlert } = await import('./alert-delivery');
    const result = await deliverAlert({
      id: Math.floor(Date.now() / 1000),
      node_id: '',
      type: 'client_release',
      severity: 'info',
      title: `New ${client} release ${tag}`,
      description: `${repo} published ${tag}${publishedAt ? ` on ${publishedAt}` : ''}. ${behind} fleet node(s) run an older ${client} version. https://github.com/${repo}/releases/tag/${tag}`,
      detected_at: new Date().toISOString(),
      status: 'active',
    });
    // No channel configured counts as not delivered, so it retries next tick.
    return result.success;
  } catch (err: any) {
    logger.error('[ClientReleases] alert delivery failed', { message: err?.message });
    return false;
  }
}
