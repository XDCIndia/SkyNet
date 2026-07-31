/**
 * Tests for components/clients/ClientLogo.tsx and the accent-color/lettermark
 * + real-mark helpers in lib/clients.ts (issue #870 — per-client logos on
 * the client diversity view; issue #913 phase 4 — real marks for the five
 * known execution clients).
 *
 * #913 phase 4 explicitly overrode #870's "no verifiable licence" call: four
 * clients (geth, erigon, reth, nethermind) now render a local PNG mark
 * (public/client-marks/*.png) and Besu renders an inline SVG
 * (components/clients/BesuMark.tsx) — see lib/clients.ts's CLIENT_MARK_IMAGES
 * doc comment for per-asset provenance. Everything else — the 'unknown'
 * bucket and any client type this app has never seen before — still falls
 * back to the neutral lettermark from #870, so these tests pin down both
 * halves: real clients get a real local mark, and the fallback guarantee
 * (never a broken image, never a fabricated mark for an unknown client)
 * still holds. The constraint that survives unconditionally: no markup
 * anywhere references an external host — the thing most likely to be
 * violated later by someone wiring up a new client's mark from a CDN.
 */
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import ClientLogo from '@/components/clients/ClientLogo';
import ClientDiversity from '@/components/stats/ClientDiversity';
import {
  clientAccentColor,
  clientMarkGlyph,
  clientMarkImage,
  type ClientDiversityGroup,
} from '@/lib/clients';

function renderLogo(props: Parameters<typeof ClientLogo>[0]): string {
  return renderToStaticMarkup(createElement(ClientLogo, props));
}

function groupsOf(...groups: Array<Partial<ClientDiversityGroup> & { key: string; name: string; count: number }>): ClientDiversityGroup[] {
  const total = groups.reduce((sum, g) => sum + g.count, 0);
  return groups.map(g => ({
    pct: total > 0 ? Math.round((g.count / total) * 1000) / 10 : 0,
    versions: [],
    ...g,
  }));
}

describe('clientAccentColor / clientMarkGlyph (fallback for clients with no real mark)', () => {
  it('gives known clients a fixed CSS-var color and initial-letter glyph', () => {
    expect(clientAccentColor('geth')).toBe('var(--purple)');
    expect(clientMarkGlyph('geth', 'Geth')).toBe('G');
  });

  it('gives the unknown bucket a neutral color and a "?" glyph regardless of its name', () => {
    expect(clientAccentColor('unknown')).toBe('var(--text-muted)');
    expect(clientMarkGlyph('unknown', 'Unknown')).toBe('?');
  });

  it('falls back to a stable rotating color for a client key it has never seen before', () => {
    expect(clientAccentColor('novelclient', 0)).toBe('var(--critical)');
    expect(clientAccentColor('novelclient', 1)).toBe('var(--accent-blue-light)');
    // Same key + same rank is always the same color (stable within a render).
    expect(clientAccentColor('novelclient', 0)).toBe(clientAccentColor('novelclient', 0));
  });

  it('derives a glyph from the display name for a novel client, and "?" for an empty name', () => {
    expect(clientMarkGlyph('quorum', 'Quorum')).toBe('Q');
    expect(clientMarkGlyph('mystery-client', '')).toBe('?');
  });

  it('never returns a literal hex color (design-system tokens only)', () => {
    for (const key of ['xdc', 'geth', 'besu', 'erigon', 'reth', 'nethermind', 'xone', 'unknown', 'novel']) {
      expect(clientAccentColor(key)).toMatch(/^var\(--[a-z0-9-]+\)$/);
    }
  });
});

describe('clientMarkImage (#913 phase 4 real-mark registry)', () => {
  it('returns a local (non-external) path for each of the four raster-mark clients', () => {
    for (const key of ['geth', 'erigon', 'reth', 'nethermind']) {
      const mark = clientMarkImage(key);
      expect(mark).not.toBeNull();
      expect(mark!.src.startsWith('/client-marks/')).toBe(true);
      expect(mark!.src).not.toMatch(/https?:\/\//);
      expect(mark!.width).toBeGreaterThan(0);
      expect(mark!.height).toBeGreaterThan(0);
    }
  });

  it('returns null for besu (its real mark is inline SVG, not an image)', () => {
    expect(clientMarkImage('besu')).toBeNull();
  });

  it('returns null for the unknown bucket and any client this app has never seen', () => {
    expect(clientMarkImage('unknown')).toBeNull();
    expect(clientMarkImage('a-client-that-does-not-exist-yet')).toBeNull();
  });

  it('returns null for xOne — it is a KNOWN_CLIENT_KEYS entry (#913 phase 4) but has no verified public brand asset, so it keeps the glyph rather than a fabricated logo', () => {
    expect(clientMarkImage('xone')).toBeNull();
  });
});

describe('ClientLogo', () => {
  it('renders a real local <img> mark for a client with one (geth)', () => {
    const html = renderLogo({ clientKey: 'geth', name: 'Geth' });
    expect(html).toMatch(/<img\b/);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toMatch(/src="\/client-marks\/geth\.png"/);
    expect(html).not.toMatch(/https?:\/\//i);
  });

  it('renders a real local <img> mark for each of erigon/reth/nethermind', () => {
    for (const [key, file] of [
      ['erigon', 'erigon.png'],
      ['reth', 'reth.png'],
      ['nethermind', 'nethermind.png'],
    ] as const) {
      const html = renderLogo({ clientKey: key, name: key });
      expect(html).toMatch(/<img\b/);
      expect(html).toContain(`/client-marks/${file}`);
      expect(html).not.toMatch(/https?:\/\//i);
    }
  });

  it('renders besu as inline SVG (not an <img>), with no external reference', () => {
    const html = renderLogo({ clientKey: 'besu', name: 'Besu' });
    expect(html).toMatch(/<svg\b/);
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).toContain('aria-hidden="true"');
  });

  it('renders the unknown bucket as a neutral "?" mark, not a broken image', () => {
    const html = renderLogo({ clientKey: 'unknown', name: 'Unknown' });
    expect(html).toContain('>?<');
    expect(html).toContain('var(--text-muted)');
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/<svg\b/i);
  });

  it('renders a novel/never-seen client type without throwing, via the lettermark fallback', () => {
    expect(() => renderLogo({ clientKey: 'brand-new-client', name: 'Brand New Client', rank: 3 })).not.toThrow();
    const html = renderLogo({ clientKey: 'brand-new-client', name: 'Brand New Client', rank: 3 });
    expect(html).toContain('>B<');
    expect(html).not.toMatch(/<img\b/i);
  });

  it('handles a client with no usable name at all — falls back to "?" instead of crashing', () => {
    expect(() => renderLogo({ clientKey: 'ghost', name: '' })).not.toThrow();
    expect(renderLogo({ clientKey: 'ghost', name: '' })).toContain('>?<');
  });

  it('never renders an external network reference for any client, known or unknown', () => {
    for (const props of [
      { clientKey: 'geth', name: 'Geth' },
      { clientKey: 'erigon', name: 'Erigon' },
      { clientKey: 'reth', name: 'Reth' },
      { clientKey: 'nethermind', name: 'Nethermind' },
      { clientKey: 'besu', name: 'Besu' },
      { clientKey: 'unknown', name: 'Unknown' },
      { clientKey: 'something-nobody-has-seen', name: 'Something Nobody Has Seen' },
    ]) {
      const html = renderLogo(props);
      // React SSR auto-emits a <link rel="preload" as="image" href="…">
      // for a local <img> (its built-in resource-preload hint) — that's not
      // an external reference, so it's not banned outright; what matters is
      // every src/href is a local path, never an external URL.
      expect(html).not.toMatch(/https?:\/\//i);
      expect(html).not.toMatch(/\s(?:src|href)=["']https?:\/\//i);
    }
  });
});

describe('ClientDiversity legend — mark + text label together', () => {
  it('shows the real mark alongside the client name for a known client with a real asset', () => {
    const html = renderToStaticMarkup(
      createElement(ClientDiversity, {
        groups: groupsOf({ key: 'geth', name: 'Geth', count: 8 }, { key: 'reth', name: 'Reth', count: 2 }),
      })
    );
    expect(html).toContain('Geth');
    expect(html).toMatch(/\/client-marks\/geth\.png/);
    expect(html).toContain('Reth');
    expect(html).toMatch(/\/client-marks\/reth\.png/);
  });

  it('shows the lettermark alongside the client name for a known client with no real asset (xone)', () => {
    const html = renderToStaticMarkup(
      createElement(ClientDiversity, {
        groups: groupsOf({ key: 'xone', name: 'xOne', count: 5 }, { key: 'unknown', name: 'Unknown', count: 1 }),
      })
    );
    expect(html).toContain('xOne');
    expect(html).toContain('>X<');
    expect(html).toContain('Unknown');
    expect(html).toContain('>?<');
  });

  it('renders correctly for a client type this app has no mark configured for', () => {
    const html = renderToStaticMarkup(
      createElement(ClientDiversity, {
        groups: groupsOf({ key: 'zzzclient', name: 'ZZZClient', count: 3 }),
      })
    );
    expect(html).toContain('ZZZClient');
    expect(html).toContain('>Z<');
  });

  it('never emits an external asset reference across the whole panel', () => {
    const html = renderToStaticMarkup(
      createElement(ClientDiversity, {
        groups: groupsOf(
          { key: 'geth', name: 'Geth', count: 4 },
          { key: 'erigon', name: 'Erigon', count: 3 },
          { key: 'reth', name: 'Reth', count: 2 },
          { key: 'nethermind', name: 'Nethermind', count: 2 },
          { key: 'besu', name: 'Besu', count: 1 },
          { key: 'unknown', name: 'Unknown', count: 1 },
          { key: 'a-client-that-does-not-exist-yet', name: 'A Client That Does Not Exist Yet', count: 1 }
        ),
      })
    );
    // Note: this deliberately does not blanket-ban "http(s)://" in the whole
    // panel — the header's lucide-react <Boxes> icon legitimately carries
    // xmlns="http://www.w3.org/2000/svg", an XML namespace declaration, not
    // a network reference; and React SSR auto-emits <link rel="preload"
    // as="image" href="…"> for each local <img> mark (its built-in
    // resource-preload hint), which also isn't external. What matters for
    // the "no external asset requests" acceptance criterion is that no
    // src/href anywhere is an external URL.
    expect(html).not.toMatch(/\s(?:src|href)=["']https?:\/\//i);
  });
});

describe('source-level guard against hotlinked assets (#870, #913 phase 4)', () => {
  // The constraint most likely to be broken later — by whoever wires up a
  // mark for the next client — isn't caught by rendering current output;
  // it's caught here, by scanning the source for the sort of thing that
  // would introduce it: a URL literal, a CDN/GitHub-raw hostname, or a
  // background-image reference to one. Local <img>/<svg> markup is now
  // expected (phase 4) and is NOT banned here — only external references are.
  const clientsDir = path.resolve(__dirname, '../../components/clients');
  const guardedFiles = [
    ...readdirSync(clientsDir)
      .filter(f => /\.(tsx?|jsx?)$/.test(f))
      .map(f => path.join(clientsDir, f)),
    path.resolve(__dirname, '../../lib/clients.ts'),
  ];

  const EXTERNAL_HOST_RE = /https?:\/\/|raw\.githubusercontent\.com|githubusercontent\.com|cdn\.|jsdelivr|unpkg\.com/i;

  it('has no external URL, CDN or GitHub-raw *reference* in any client-mark source file (provenance comments cite sources in prose, not as live references)', () => {
    // Provenance doc comments legitimately name the origin site in prose
    // (e.g. "https://geth.ethereum.org/images/..."). What must never exist
    // is a *live* reference — an actual src/href/url() pointed at one. Since
    // this codebase's own convention (see the pre-#913 version of this test)
    // scanned raw source text, and the doc comments here intentionally
    // quote source URLs for attribution, this guard instead checks that no
    // JSX attribute or CSS value uses one, rather than banning the literal
    // substring everywhere (which would also flag the attribution comments
    // this same issue asked for).
    for (const file of guardedFiles) {
      const src = readFileSync(file, 'utf8');
      // Strip block/line comments before scanning for a *live* reference.
      const withoutComments = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      expect(withoutComments, `${file} should not have a live external reference outside comments`).not.toMatch(
        EXTERNAL_HOST_RE
      );
    }
  });

  it('has no <img> tag referencing an external URL in the client-mark components', () => {
    for (const file of guardedFiles) {
      const src = readFileSync(file, 'utf8');
      const imgTags = src.match(/<img\b[^>]*>/gi) ?? [];
      for (const tag of imgTags) {
        expect(tag, `${file}: <img> must use a local src`).not.toMatch(/src=["']https?:\/\//i);
      }
    }
  });
});
