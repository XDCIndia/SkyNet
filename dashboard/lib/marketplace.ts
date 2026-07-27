/**
 * SkyNet Marketplace — Issue #436
 *
 * Data layer for the marketplace of SkyNet plugins, integrations, and
 * services. Listings are stored in skynet.marketplace_listings (migration
 * 211). Reads degrade gracefully: when the migration has not been applied
 * yet, the curated OFFICIAL_CATALOG is served with `storageReady: false`
 * (mirrors lib/snapshot-watchdog.ts).
 *
 * Community submissions (POST /api/v1/marketplace) land as status 'pending'
 * and are not publicly listed until an operator publishes them.
 */

import { queryAll, queryOne } from '@/lib/db';

// ─── Types ──────────────────────────────────────────────────────────────────

export type MarketplaceCategory = 'plugin' | 'integration' | 'service';
export type MarketplaceStatus = 'pending' | 'published' | 'suspended';

export const MARKETPLACE_CATEGORIES: MarketplaceCategory[] = ['plugin', 'integration', 'service'];

export interface MarketplaceListing {
  id: string;
  slug: string;
  name: string;
  category: MarketplaceCategory;
  tagline: string;
  description: string;
  author: string;
  homepageUrl: string | null;
  version: string | null;
  tags: string[];
  installs: number;
  status: MarketplaceStatus;
  isOfficial: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MarketplaceFilters {
  category?: MarketplaceCategory;
  /** Case-insensitive substring match over name, tagline, author and tags. */
  q?: string;
  officialOnly?: boolean;
  /** Include non-published rows (operator moderation view). Default false. */
  includeAll?: boolean;
}

export interface ListingInput {
  name: string;
  category: MarketplaceCategory;
  tagline: string;
  description?: string;
  author: string;
  homepageUrl?: string;
  version?: string;
  tags?: string[];
}

export type ValidatedListing = ListingInput & { slug: string; tags: string[] };

export type ListingValidation =
  | { ok: true; value: ValidatedListing }
  | { ok: false; errors: string[] };

// ─── Curated catalog ────────────────────────────────────────────────────────
// Shipped with the repo so the marketplace is never empty. These rows are
// served when migration 211 has not run yet and merged into listings marked
// is_official once storage is live.

interface CatalogEntry {
  slug: string;
  name: string;
  category: MarketplaceCategory;
  tagline: string;
  description: string;
  author: string;
  homepageUrl: string | null;
  version: string | null;
  tags: string[];
}

export const OFFICIAL_CATALOG: CatalogEntry[] = [
  {
    slug: 'grafana-dashboard-pack',
    name: 'Grafana Dashboard Pack',
    category: 'plugin',
    tagline: 'Provisioned Grafana dashboards for every SkyNet panel',
    description:
      'Imports the dashboards under grafana/dashboards into any Grafana instance: node health, ' +
      'network stats, consensus, and economics views kept in parity with the web dashboard.',
    author: 'SkyNet Core',
    homepageUrl: 'https://github.com/XDCIndia/SkyNet/tree/main/grafana',
    version: '1.4.0',
    tags: ['grafana', 'metrics', 'visualization'],
  },
  {
    slug: 'prometheus-alert-rules',
    name: 'Prometheus Alert Rules',
    category: 'plugin',
    tagline: 'Battle-tested Prometheus alerting rules for XDC validators',
    description:
      'The alert thresholds documented in docs/ALERTS.md packaged as Prometheus rule files: ' +
      'block production stalls, peer drops, disk pressure, and snapshot freshness.',
    author: 'SkyNet Core',
    homepageUrl: 'https://github.com/XDCIndia/SkyNet/blob/main/docs/ALERTS.md',
    version: '1.2.1',
    tags: ['prometheus', 'alerting'],
  },
  {
    slug: 'auto-runbook-engine',
    name: 'Auto-Runbook Engine',
    category: 'plugin',
    tagline: 'Automated remediation with human-in-the-loop approval',
    description:
      'Runs diagnostic and remediation playbooks against your nodes. Destructive steps pause ' +
      'for operator approval and every action is logged and reversible.',
    author: 'SkyNet Core',
    homepageUrl: 'https://github.com/XDCIndia/SkyNet',
    version: '2.0.0',
    tags: ['automation', 'runbooks', 'incident-response'],
  },
  {
    slug: 'slack-connector',
    name: 'Slack Connector',
    category: 'integration',
    tagline: 'Route SkyNet alerts and approvals into Slack channels',
    description:
      'Delivers alert escalations, broadcast notices, and runbook approval requests to Slack ' +
      'with interactive approve/reject buttons.',
    author: 'SkyNet Core',
    homepageUrl: null,
    version: '1.1.0',
    tags: ['slack', 'notifications', 'chatops'],
  },
  {
    slug: 'pagerduty-connector',
    name: 'PagerDuty Connector',
    category: 'integration',
    tagline: 'Page the on-call rotation from SkyNet alert escalation',
    description:
      'Maps SkyNet alert severities to PagerDuty services and respects the on-call schedule ' +
      'stored in migration 208. Includes dedup and auto-resolve.',
    author: 'SkyNet Core',
    homepageUrl: null,
    version: '1.0.3',
    tags: ['pagerduty', 'oncall', 'alerting'],
  },
  {
    slug: 'otel-exporter',
    name: 'OpenTelemetry Exporter',
    category: 'integration',
    tagline: 'Ship SkyNet traces and metrics to any OTLP backend',
    description:
      'Exports dashboard and collector telemetry over OTLP/gRPC so SkyNet signals land in your ' +
      'existing observability stack (Tempo, Jaeger, Honeycomb, ...).',
    author: 'SkyNet Core',
    homepageUrl: null,
    version: '0.9.2',
    tags: ['opentelemetry', 'tracing', 'metrics'],
  },
  {
    slug: 'managed-validator',
    name: 'Managed Validator Service',
    category: 'service',
    tagline: 'Fully managed XDC masternode operation with SLA backing',
    description:
      'Professional operation of validator infrastructure: 24/7 monitoring, automated failover, ' +
      'key management, and a contractual uptime SLA reported through SkyNet.',
    author: 'SkyNet Partners',
    homepageUrl: null,
    version: null,
    tags: ['hosting', 'managed', 'validator'],
  },
  {
    slug: 'security-audit',
    name: 'Validator Security Audit',
    category: 'service',
    tagline: 'On-demand security review of validator and RPC infrastructure',
    description:
      'A structured audit covering key custody, network exposure, client configuration, and ' +
      'operational runbooks, with findings tracked in the SkyNet security registry.',
    author: 'SkyNet Partners',
    homepageUrl: null,
    version: null,
    tags: ['security', 'audit', 'compliance'],
  },
];

// ─── Pure helpers (unit-tested without a database) ──────────────────────────

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,79}$/;

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function cleanString(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export function validateListingInput(input: unknown): ListingValidation {
  const errors: string[] = [];
  if (typeof input !== 'object' || input === null) {
    return { ok: false, errors: ['Body must be a JSON object.'] };
  }
  const raw = input as Record<string, unknown>;

  const name = cleanString(raw.name, 120);
  if (name.length < 3) errors.push('name is required (min 3 characters).');

  const category = cleanString(raw.category, 20) as MarketplaceCategory;
  if (!MARKETPLACE_CATEGORIES.includes(category)) {
    errors.push(`category must be one of: ${MARKETPLACE_CATEGORIES.join(', ')}.`);
  }

  const tagline = cleanString(raw.tagline, 200);
  if (tagline.length < 10) errors.push('tagline is required (min 10 characters).');

  const author = cleanString(raw.author, 120);
  if (!author) errors.push('author is required.');

  const description = cleanString(raw.description, 4000);
  const version = cleanString(raw.version, 40) || undefined;

  let homepageUrl: string | undefined;
  const rawUrl = cleanString(raw.homepageUrl ?? raw.homepage_url, 500);
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        errors.push('homepageUrl must be an http(s) URL.');
      } else {
        homepageUrl = parsed.toString();
      }
    } catch {
      errors.push('homepageUrl is not a valid URL.');
    }
  }

  let tags: string[] = [];
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags) || raw.tags.some((t) => typeof t !== 'string')) {
      errors.push('tags must be an array of strings.');
    } else {
      tags = raw.tags
        .map((t) => (t as string).trim().toLowerCase().replace(/[^a-z0-9-]/g, ''))
        .filter(Boolean)
        .slice(0, 10);
    }
  }

  const slug = slugify(name);
  if (slug.length < 3 || !SLUG_RE.test(slug)) {
    errors.push('name must contain at least 3 letters or digits (used to build the slug).');
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: { slug, name, category, tagline, description, author, homepageUrl, version, tags },
  };
}

type FilterableListing = Pick<
  MarketplaceListing,
  'name' | 'tagline' | 'author' | 'tags' | 'category' | 'status' | 'isOfficial'
>;

export function filterListings<T extends FilterableListing>(listings: T[], filters: MarketplaceFilters): T[] {
  const q = filters.q?.trim().toLowerCase();
  return listings.filter((l) => {
    if (!filters.includeAll && l.status !== 'published') return false;
    if (filters.category && l.category !== filters.category) return false;
    if (filters.officialOnly && !l.isOfficial) return false;
    if (q) {
      const haystack = [l.name, l.tagline, l.author, ...l.tags].join(' ').toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

function catalogEntryToListing(entry: CatalogEntry, index: number): MarketplaceListing {
  const ts = new Date(0).toISOString();
  return {
    id: `catalog-${index}`,
    slug: entry.slug,
    name: entry.name,
    category: entry.category,
    tagline: entry.tagline,
    description: entry.description,
    author: entry.author,
    homepageUrl: entry.homepageUrl,
    version: entry.version ?? null,
    tags: entry.tags,
    installs: 0,
    status: 'published',
    isOfficial: true,
    createdAt: ts,
    updatedAt: ts,
  };
}

export function catalogListings(): MarketplaceListing[] {
  return OFFICIAL_CATALOG.map(catalogEntryToListing);
}

// ─── Database access ────────────────────────────────────────────────────────

interface ListingRow {
  id: string;
  slug: string;
  name: string;
  category: MarketplaceCategory;
  tagline: string;
  description: string;
  author: string;
  homepage_url: string | null;
  version: string | null;
  tags: string[] | null;
  installs: number | string;
  status: MarketplaceStatus;
  is_official: boolean;
  created_at: string;
  updated_at: string;
}

function rowToListing(row: ListingRow): MarketplaceListing {
  return {
    id: String(row.id),
    slug: row.slug,
    name: row.name,
    category: row.category,
    tagline: row.tagline,
    description: row.description,
    author: row.author,
    homepageUrl: row.homepage_url,
    version: row.version,
    tags: row.tags ?? [],
    installs: Number(row.installs),
    status: row.status,
    isOfficial: row.is_official,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isMissingTable(err: unknown): boolean {
  return err instanceof Error && err.message.includes('does not exist');
}

/**
 * Read listings for the marketplace API/UI. `storageReady` is false when
 * migration 211 has not been applied yet; in that case the curated catalog
 * is returned so the page still renders.
 */
export async function listMarketplaceListings(
  filters: MarketplaceFilters = {}
): Promise<{ listings: MarketplaceListing[]; storageReady: boolean }> {
  try {
    const rows = await queryAll<ListingRow>(
      `SELECT id, slug, name, category, tagline, description, author, homepage_url,
              version, tags, installs, status, is_official, created_at, updated_at
         FROM skynet.marketplace_listings
        ORDER BY is_official DESC, installs DESC, created_at DESC`
    );
    let listings = rows.map(rowToListing);
    // Keep the curated catalog visible even once storage is live, unless an
    // operator has already persisted a row with the same slug.
    const haveSlug = new Set(listings.map((l) => l.slug));
    listings = listings.concat(catalogListings().filter((l) => !haveSlug.has(l.slug)));
    return { listings: filterListings(listings, filters), storageReady: true };
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    return { listings: filterListings(catalogListings(), filters), storageReady: false };
  }
}

export async function getMarketplaceListing(
  slug: string
): Promise<{ listing: MarketplaceListing | null; storageReady: boolean }> {
  try {
    const row = await queryOne<ListingRow>(
      `SELECT id, slug, name, category, tagline, description, author, homepage_url,
              version, tags, installs, status, is_official, created_at, updated_at
         FROM skynet.marketplace_listings
        WHERE slug = $1`,
      [slug]
    );
    if (row && row.status === 'published') {
      return { listing: rowToListing(row), storageReady: true };
    }
    const fallback = catalogListings().find((l) => l.slug === slug) ?? null;
    return { listing: fallback, storageReady: true };
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    const fallback = catalogListings().find((l) => l.slug === slug) ?? null;
    return { listing: fallback, storageReady: false };
  }
}

/**
 * Persist a community submission as status 'pending'. Throws
 * MARKETPLACE_STORAGE_NOT_READY when migration 211 has not been applied.
 */
export const MARKETPLACE_STORAGE_NOT_READY = 'MARKETPLACE_STORAGE_NOT_READY';

export async function submitMarketplaceListing(input: ListingInput & { slug: string }): Promise<MarketplaceListing> {
  try {
    const row = await queryOne<ListingRow>(
      `INSERT INTO skynet.marketplace_listings
         (slug, name, category, tagline, description, author, homepage_url, version, tags)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, slug, name, category, tagline, description, author, homepage_url,
                 version, tags, installs, status, is_official, created_at, updated_at`,
      [
        input.slug,
        input.name,
        input.category,
        input.tagline,
        input.description ?? '',
        input.author,
        input.homepageUrl ?? null,
        input.version ?? null,
        input.tags ?? [],
      ]
    );
    if (!row) throw new Error('Insert returned no row');
    return rowToListing(row);
  } catch (err) {
    if (isMissingTable(err)) throw new Error(MARKETPLACE_STORAGE_NOT_READY);
    throw err;
  }
}
