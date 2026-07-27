/**
 * Unit tests for NodesPageContent helpers (Issue #98).
 */
import { describe, it, expect } from 'vitest';
import { getScoreGrade, getClientBadge } from '@/app/nodes/NodesPageContent';
import type { SkyNetNode } from '@/lib/types';

describe('NodesPageContent helpers', () => {
  describe('getScoreGrade', () => {
    it('returns A for fully synced nodes with healthy peers', () => {
      const node: Pick<SkyNetNode, 'status' | 'syncPercent' | 'peerCount'> = {
        status: 'healthy', syncPercent: 99.5, peerCount: 8,
      };
      expect(getScoreGrade(node)).toBe('A');
    });

    it('returns F for offline nodes', () => {
      const node: Pick<SkyNetNode, 'status' | 'syncPercent' | 'peerCount'> = {
        status: 'offline', syncPercent: 100, peerCount: 10,
      };
      expect(getScoreGrade(node)).toBe('F');
    });

    it('returns C for nodes syncing below 95%', () => {
      const node: Pick<SkyNetNode, 'status' | 'syncPercent' | 'peerCount'> = {
        status: 'syncing', syncPercent: 92, peerCount: 4,
      };
      expect(getScoreGrade(node)).toBe('C');
    });
  });

  describe('getClientBadge', () => {
    it('normalizes GP5 client with blue diamond icon', () => {
      const badge = getClientBadge('geth-pr5', 'v2.6.8');
      expect(badge.label).toBe('GP5');
      expect(badge.icon).toBe('🔹');
    });

    it('normalizes Erigon with orange circle icon', () => {
      const badge = getClientBadge('erigon', 'v2.60.0');
      expect(badge.label).toBe('Erigon');
      expect(badge.icon).toBe('🟠');
    });

    it('normalizes Nethermind/NM with purple circle icon', () => {
      const badge = getClientBadge('nm');
      expect(badge.label).toBe('NM');
      expect(badge.icon).toBe('🟣');
    });

    it('normalizes Reth with green circle icon', () => {
      const badge = getClientBadge('reth');
      expect(badge.label).toBe('Reth');
      expect(badge.icon).toBe('🟢');
    });
  });
});
