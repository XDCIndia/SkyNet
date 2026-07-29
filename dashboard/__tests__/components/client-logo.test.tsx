/**
 * Tests for components/clients/ClientLogo.tsx and the accent-color/lettermark
 * helpers in lib/clients.ts (issue #870 — per-client logos on the client
 * diversity view).
 *
 * No third-party client logos are embedded in this app: they're trademarked
 * marks we have no way to verify a usage licence for from this environment,
 * so every client gets a neutral lettermark instead (PR #870). These tests
 * pin down the fallback behavior that guarantee depends on: a known client
 * renders its glyph, the 'unknown' bucket and any client type this app has
 * never seen before both render a sane neutral mark rather than throwing or
 * rendering a broken asset, and no markup anywhere references an external
 * host — the constraint most likely to be violated later by someone wiring
 * up a "real" logo for a new client.
 */
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import ClientLogo from '@/components/clients/ClientLogo';
import ClientDiversity from '@/components/stats/ClientDiversity';
import { clientAccentColor, clientMarkGlyph, type ClientDiversityGroup } from '@/lib/clients';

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

describe('clientAccentColor / clientMarkGlyph', () => {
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

describe('ClientLogo', () => {
  it('renders a known client mark: glyph, per-client color, decorative (aria-hidden)', () => {
    const html = renderLogo({ clientKey: 'geth', name: 'Geth' });
    expect(html).toContain('>G<');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('var(--purple)');
  });

  it('renders the unknown bucket as a neutral "?" mark, not a broken image', () => {
    const html = renderLogo({ clientKey: 'unknown', name: 'Unknown' });
    expect(html).toContain('>?<');
    expect(html).toContain('var(--text-muted)');
    expect(html).not.toContain('<img');
  });

  it('renders a novel/never-seen client type without throwing, via the lettermark fallback', () => {
    expect(() => renderLogo({ clientKey: 'brand-new-client', name: 'Brand New Client', rank: 3 })).not.toThrow();
    const html = renderLogo({ clientKey: 'brand-new-client', name: 'Brand New Client', rank: 3 });
    expect(html).toContain('>B<');
  });

  it('handles a client with no usable name at all — falls back to "?" instead of crashing', () => {
    expect(() => renderLogo({ clientKey: 'ghost', name: '' })).not.toThrow();
    expect(renderLogo({ clientKey: 'ghost', name: '' })).toContain('>?<');
  });

  it('never renders an <img>, <svg> or any element capable of an external network request', () => {
    for (const props of [
      { clientKey: 'geth', name: 'Geth' },
      { clientKey: 'unknown', name: 'Unknown' },
      { clientKey: 'something-nobody-has-seen', name: 'Something Nobody Has Seen' },
    ]) {
      const html = renderLogo(props);
      expect(html).not.toMatch(/<img\b/i);
      expect(html).not.toMatch(/<svg\b/i);
      expect(html).not.toMatch(/<link\b/i);
      // No src/href of any kind, and specifically no external URL.
      expect(html).not.toMatch(/\bsrc=/i);
      expect(html).not.toMatch(/https?:\/\//i);
    }
  });
});

describe('ClientDiversity legend — mark + text label together', () => {
  it('shows the lettermark alongside the client name for a known client', () => {
    const html = renderToStaticMarkup(
      createElement(ClientDiversity, {
        groups: groupsOf({ key: 'geth', name: 'Geth', count: 8 }, { key: 'reth', name: 'Reth', count: 2 }),
      })
    );
    expect(html).toContain('Geth');
    expect(html).toContain('>G<');
    expect(html).toContain('Reth');
    expect(html).toContain('>R<');
  });

  it('shows the neutral mark alongside the "Unknown" label for the unknown bucket', () => {
    const html = renderToStaticMarkup(
      createElement(ClientDiversity, {
        groups: groupsOf({ key: 'geth', name: 'Geth', count: 5 }, { key: 'unknown', name: 'Unknown', count: 1 }),
      })
    );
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
    // xmlns="http://www.w3.org/2000/svg", which is an XML namespace
    // declaration, not a network reference. What matters for the "no
    // external asset requests" acceptance criterion is that nothing loads a
    // resource from one, i.e. no <img>/<link> tag and no src/href pointing
    // at an external URL.
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/\s(?:src|href)=["']https?:\/\//i);
  });
});

describe('source-level guard against hotlinked assets (#870)', () => {
  // The constraint most likely to be broken later — by whoever wires up a
  // "real" logo for the next client — isn't caught by rendering current
  // output; it's caught here, by scanning the source for the sort of thing
  // that would introduce it: a URL literal, a CDN/GitHub-raw hostname, or an
  // <img>/<link>/background-image reference to one.
  const clientsDir = path.resolve(__dirname, '../../components/clients');
  const guardedFiles = [
    ...readdirSync(clientsDir)
      .filter(f => /\.(tsx?|jsx?)$/.test(f))
      .map(f => path.join(clientsDir, f)),
    path.resolve(__dirname, '../../lib/clients.ts'),
  ];

  const EXTERNAL_HOST_RE = /https?:\/\/|raw\.githubusercontent\.com|githubusercontent\.com|cdn\.|jsdelivr|unpkg\.com/i;

  it('has no external URL, CDN or GitHub-raw reference in any client-mark source file', () => {
    for (const file of guardedFiles) {
      const src = readFileSync(file, 'utf8');
      expect(src, `${file} should not reference an external host`).not.toMatch(EXTERNAL_HOST_RE);
    }
  });

  it('has no <img> tag anywhere in the client-mark components', () => {
    for (const file of guardedFiles) {
      const src = readFileSync(file, 'utf8');
      expect(src, `${file} should not render <img>`).not.toMatch(/<img\b/i);
    }
  });
});
