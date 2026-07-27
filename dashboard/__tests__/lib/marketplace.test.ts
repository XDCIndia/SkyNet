/**
 * Unit tests for the SkyNet Marketplace data layer (#436) — pure helpers only:
 * slug generation, submission validation, and listing filters. Database-backed
 * functions (listMarketplaceListings, submitMarketplaceListing) are exercised
 * through the API route against a migrated dev database.
 */

import { describe, it, expect } from 'vitest';
import {
  slugify,
  validateListingInput,
  filterListings,
  catalogListings,
  OFFICIAL_CATALOG,
  MARKETPLACE_CATEGORIES,
} from '@/lib/marketplace';

describe('slugify', () => {
  it('builds lowercase URL-safe slugs', () => {
    expect(slugify('Grafana Dashboard Pack')).toBe('grafana-dashboard-pack');
    expect(slugify('  OpenTelemetry Exporter!! ')).toBe('opentelemetry-exporter');
    expect(slugify('PagerDuty.io Connector')).toBe('pagerduty-io-connector');
  });

  it('caps slugs at 80 characters', () => {
    expect(slugify('a'.repeat(200)).length).toBeLessThanOrEqual(80);
  });
});

describe('validateListingInput', () => {
  const valid = {
    name: 'My Cool Plugin',
    category: 'plugin',
    tagline: 'Does something genuinely useful for operators',
    author: 'Acme Inc',
  };

  it('accepts a minimal valid submission and derives the slug', () => {
    const result = validateListingInput(valid);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.slug).toBe('my-cool-plugin');
      expect(result.value.tags).toEqual([]);
    }
  });

  it('rejects non-object bodies', () => {
    expect(validateListingInput(null).ok).toBe(false);
    expect(validateListingInput('nope').ok).toBe(false);
  });

  it('requires name, valid category, tagline, and author', () => {
    const result = validateListingInput({});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join(' ')).toMatch(/name is required/);
      expect(result.errors.join(' ')).toMatch(/category must be one of/);
      expect(result.errors.join(' ')).toMatch(/tagline is required/);
      expect(result.errors.join(' ')).toMatch(/author is required/);
    }
  });

  it('rejects unknown categories', () => {
    const result = validateListingInput({ ...valid, category: 'widget' });
    expect(result.ok).toBe(false);
  });

  it('rejects non-http(s) and malformed homepage URLs', () => {
    expect(validateListingInput({ ...valid, homepageUrl: 'ftp://x' }).ok).toBe(false);
    expect(validateListingInput({ ...valid, homepageUrl: 'not a url' }).ok).toBe(false);
    expect(validateListingInput({ ...valid, homepageUrl: 'https://example.com/x' }).ok).toBe(true);
  });

  it('normalizes tags: lowercase, stripped of unsafe chars, capped at 10', () => {
    const result = validateListingInput({
      ...valid,
      tags: ['Grafana', ' bad tag! ', ...Array.from({ length: 12 }, (_, i) => `t${i}`)],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.tags[0]).toBe('grafana');
      expect(result.value.tags[1]).toBe('badtag');
      expect(result.value.tags.length).toBe(10);
    }
  });

  it('rejects tags that are not a string array', () => {
    expect(validateListingInput({ ...valid, tags: 'grafana' }).ok).toBe(false);
  });

  it('rejects names too short to form a usable slug', () => {
    expect(validateListingInput({ ...valid, name: '!!' }).ok).toBe(false);
  });
});

describe('filterListings', () => {
  const base = catalogListings();

  it('shows only published listings by default', () => {
    const pending = { ...base[0]!, slug: 'x', status: 'pending' as const };
    expect(filterListings([pending], {})).toHaveLength(0);
    expect(filterListings([pending], { includeAll: true })).toHaveLength(1);
  });

  it('filters by category', () => {
    const plugins = filterListings(base, { category: 'plugin' });
    expect(plugins.length).toBeGreaterThan(0);
    expect(plugins.every((l) => l.category === 'plugin')).toBe(true);
  });

  it('matches the query against name, tagline, author, and tags', () => {
    expect(filterListings(base, { q: 'grafana' }).length).toBeGreaterThan(0);
    expect(filterListings(base, { q: 'chatops' }).length).toBeGreaterThan(0); // tag match
    expect(filterListings(base, { q: 'no-such-thing-xyz' })).toHaveLength(0);
  });

  it('officialOnly keeps curated entries', () => {
    const official = filterListings(base, { officialOnly: true });
    expect(official.length).toBe(base.length);
    const community = { ...base[0]!, slug: 'y', isOfficial: false };
    expect(filterListings([community], { officialOnly: true })).toHaveLength(0);
  });
});

describe('OFFICIAL_CATALOG', () => {
  it('covers every marketplace category', () => {
    for (const c of MARKETPLACE_CATEGORIES) {
      expect(OFFICIAL_CATALOG.some((e) => e.category === c)).toBe(true);
    }
  });

  it('uses unique, well-formed slugs', () => {
    const slugs = OFFICIAL_CATALOG.map((e) => e.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const slug of slugs) {
      expect(slug).toMatch(/^[a-z0-9][a-z0-9-]{1,79}$/);
    }
  });

  it('catalogListings marks every entry official and published', () => {
    for (const l of catalogListings()) {
      expect(l.isOfficial).toBe(true);
      expect(l.status).toBe('published');
    }
  });
});
