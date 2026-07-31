/**
 * Tests for lib/chain-identity.ts (#916 §4.3 — "what identifies a network at
 * row scale"). The dot-class table is the same one previously private to
 * NetworkSelector.tsx; these tests pin its values so the two consumers
 * (NetworkSelector, RecentBlocks) can never silently drift.
 */
import { describe, it, expect } from 'vitest';
import { dotClassFor, isSyntheticIdName, showChainIdSuffix, chainIdentity } from '@/lib/chain-identity';

describe('dotClassFor', () => {
  it('uses the known theme-var colors for mainnet/apothem/devnet', () => {
    expect(dotClassFor(50)).toBe('bg-[var(--accent-blue)]');
    expect(dotClassFor(51)).toBe('bg-[var(--success)]');
    expect(dotClassFor(5151)).toBe('bg-[var(--warning)]');
  });

  it('falls back to a muted neutral dot for unknown chains — never a fabricated brand color', () => {
    expect(dotClassFor(34093)).toBe('bg-[var(--text-muted)]');
    expect(dotClassFor(20931)).toBe('bg-[var(--text-muted)]');
  });
});

describe('isSyntheticIdName / showChainIdSuffix (#916 §4.3)', () => {
  it('detects the exact fallback shape "Network {id}"', () => {
    expect(isSyntheticIdName(20931, 'Network 20931')).toBe(true);
    expect(showChainIdSuffix(20931, 'Network 20931')).toBe(false);
  });

  it('shows the suffix for a real registry name, even one containing the id as a substring', () => {
    // #826: 34093's registry name is "XDC Network 34093", not the bare
    // synthesized fallback "Network 34093" — the suffix still earns its
    // place (disambiguation + ?net= vocabulary), it just isn't the exact
    // repeated-value noise the fallback case is.
    expect(isSyntheticIdName(34093, 'XDC Network 34093')).toBe(false);
    expect(showChainIdSuffix(34093, 'XDC Network 34093')).toBe(true);
  });

  it('shows the suffix for registered chains with a real name', () => {
    expect(showChainIdSuffix(50, 'XDC Mainnet')).toBe(true);
    expect(showChainIdSuffix(51, 'XDC Apothem')).toBe(true);
  });
});

describe('chainIdentity', () => {
  it('bundles name/dot/suffix consistently for a registered chain', () => {
    const id = chainIdentity(50);
    expect(id).toEqual({
      chainId: 50,
      name: 'XDC Mainnet',
      dotClass: 'bg-[var(--accent-blue)]',
      showIdSuffix: true,
    });
  });

  it('suppresses the id suffix for an unregistered chain (the exact #916 defect)', () => {
    const id = chainIdentity(20931);
    expect(id.name).toBe('Network 20931');
    expect(id.showIdSuffix).toBe(false);
  });
});
