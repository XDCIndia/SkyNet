/**
 * Developer activity ingestion (issue #757).
 *
 * Pulls commit activity across the repos of the XDC GitHub organization via
 * the GitHub REST API and reduces it to a daily summary (commits + distinct
 * active developers) that /api/cron/developer-activity upserts into
 * skynet.developer_activity_snapshots (migration 168). The analytics
 * dashboard renders the resulting series on its timeline.
 *
 * Configuration (see lib/env.ts):
 *   GITHUB_ORG   - organization to scan (default: XDCIndia)
 *   GITHUB_TOKEN - optional PAT; without it the scan runs on the 60 req/h
 *                  unauthenticated rate limit, which is enough for small orgs.
 */

import { env } from './env';

const GITHUB_API_BASE = 'https://api.github.com';
/** Commits fetched per repo per run — bounds the scan cost for busy repos. */
const MAX_COMMITS_PER_REPO = 100;
/** Repos listed per page — we only page once; orgs larger than this are capped. */
const MAX_REPOS = 100;

/** One commit observed in an org repo. */
export interface CommitRecord {
  /** Repository name within the org (e.g. "SkyNet"). */
  repo: string;
  /** Author identity: GitHub login when linked, else commit email/name. */
  author: string | null;
  /** ISO 8601 committer date. */
  committedAt: string;
}

/** Daily aggregate written to skynet.developer_activity_snapshots. */
export interface DeveloperActivitySummary {
  org: string;
  commits: number;
  /** Distinct non-bot authors across all repos in the window. */
  activeDevelopers: number;
  /** Repos found in the org. */
  reposTracked: number;
  /** Repos with at least one commit in the window. */
  reposActive: number;
}

export interface GitHubClientOptions {
  token?: string;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

/**
 * Bot accounts (dependabot[bot], github-actions[bot], …) must not count as
 * active developers. GitHub marks bot logins with a `[bot]` suffix; for
 * email-only identities we also match common bot local-parts.
 */
export function isBotAuthor(author: string): boolean {
  const normalized = author.trim().toLowerCase();
  if (normalized.endsWith('[bot]')) return true;
  const localPart = normalized.split('@')[0] ?? '';
  return /^(dependabot|renovate|github-actions|greenkeeper|snyk-bot|imgbot)/.test(localPart);
}

/**
 * Reduce raw commit records to the daily summary. Pure — unit-tested without
 * network access.
 */
export function aggregateCommits(
  org: string,
  commits: CommitRecord[],
  reposTracked: number
): DeveloperActivitySummary {
  const developers = new Set<string>();
  const activeRepos = new Set<string>();

  for (const commit of commits) {
    activeRepos.add(commit.repo);
    if (commit.author && !isBotAuthor(commit.author)) {
      developers.add(commit.author.trim().toLowerCase());
    }
  }

  return {
    org,
    commits: commits.length,
    activeDevelopers: developers.size,
    reposTracked,
    reposActive: activeRepos.size,
  };
}

function githubHeaders(token?: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'skynet-developer-activity',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

async function githubGet<T>(path: string, options: GitHubClientOptions): Promise<T> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(`${GITHUB_API_BASE}${path}`, {
    headers: githubHeaders(options.token),
  });
  if (!res.ok) {
    throw new Error(`GitHub API ${path} failed: ${res.status} ${res.statusText}`);
  }
  return (await res.json()) as T;
}

/** List public, non-archived, non-fork repo names for the org (first page). */
export async function listOrgRepos(org: string, options: GitHubClientOptions = {}): Promise<string[]> {
  const repos = await githubGet<Array<{ name: string; fork: boolean; archived: boolean }>>(
    `/orgs/${encodeURIComponent(org)}/repos?type=public&per_page=${MAX_REPOS}`,
    options
  );
  return repos.filter((r) => !r.fork && !r.archived).map((r) => r.name);
}

/**
 * Fetch recent commits (newest first, capped at MAX_COMMITS_PER_REPO) for one
 * repo since the given instant.
 */
export async function fetchRepoCommits(
  org: string,
  repo: string,
  sinceIso: string,
  options: GitHubClientOptions = {}
): Promise<CommitRecord[]> {
  const raw = await githubGet<
    Array<{
      author: { login: string } | null;
      commit: {
        author?: { name?: string; email?: string; date?: string } | null;
        committer?: { date?: string } | null;
      };
    }>
  >(
    `/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/commits` +
      `?since=${encodeURIComponent(sinceIso)}&per_page=${MAX_COMMITS_PER_REPO}`,
    options
  );

  const records: CommitRecord[] = [];
  for (const entry of raw) {
    const committedAt = entry.commit?.committer?.date ?? entry.commit?.author?.date;
    if (!committedAt) continue;
    records.push({
      repo,
      author:
        entry.author?.login ??
        entry.commit?.author?.email ??
        entry.commit?.author?.name ??
        null,
      committedAt,
    });
  }
  return records;
}

/**
 * Collect the activity summary for the org over the window starting at
 * `sinceIso`. A repo that fails (renamed mid-scan, permission error, …) is
 * skipped so one bad repo cannot fail the whole snapshot.
 */
export async function collectDeveloperActivity(
  org: string,
  sinceIso: string,
  options: GitHubClientOptions = {}
): Promise<DeveloperActivitySummary> {
  const repos = await listOrgRepos(org, options);
  const commits: CommitRecord[] = [];

  for (const repo of repos) {
    try {
      commits.push(...(await fetchRepoCommits(org, repo, sinceIso, options)));
    } catch (error) {
      console.warn(`[DeveloperActivity] skipping ${org}/${repo}:`, error);
    }
  }

  return aggregateCommits(org, commits, repos.length);
}

/** Org/token from validated env. */
export function getDeveloperActivityConfig(): { org: string; token?: string } {
  return { org: env.GITHUB_ORG, token: env.GITHUB_TOKEN };
}
