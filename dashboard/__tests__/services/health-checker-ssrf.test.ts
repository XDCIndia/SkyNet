/**
 * checkAllContainers / checkImageTagDrift — SSRF guard (#965).
 *
 * Both fetch skynet.nodes.agent_url — operator-supplied, screened once at
 * write time only. This is a background-job-only call site (no route
 * reflects the result on demand), but guardedFetch() re-screens the
 * resolved host right before every poll, same as the already-converted
 * lib/collector.ts RPC polling.
 *
 * These tests call the exported check functions directly (no timers) and
 * exercise the real guardedFetch / resolveTimeHostError implementation —
 * only global.fetch and the DB query layer are mocked.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { checkAllContainers, checkImageTagDrift } from '@/services/health-checker';
import { mockQuery } from '@/lib/test-utils';

const mockFetch = vi.fn();
global.fetch = mockFetch;

function mockNodesWithAgentUrl(agentUrl: string) {
  mockQuery.mockImplementation((sql: string) => {
    if (sql.includes('FROM skynet.nodes')) {
      return Promise.resolve({
        rows: [{ id: 'node-1', name: 'node-a', agent_url: agentUrl, agent_key: 'k', docker_image: 'xdc/geth:1' }],
      });
    }
    return Promise.resolve({ rows: [] });
  });
}

describe('HealthChecker — SSRF guard (#965)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('checkAllContainers (fetchAgentHealth)', () => {
    it('refuses a loopback agent_url without ever calling fetch', async () => {
      mockNodesWithAgentUrl('http://127.0.0.1:9000');
      await checkAllContainers();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('refuses the cloud metadata address without ever calling fetch', async () => {
      mockNodesWithAgentUrl('http://169.254.169.254');
      await checkAllContainers();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('refuses a private RFC1918 agent_url without ever calling fetch', async () => {
      mockNodesWithAgentUrl('http://10.0.0.7:9000');
      await checkAllContainers();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('does not let a redirect from an otherwise-valid agent_url escape the guard', async () => {
      mockNodesWithAgentUrl('http://65.21.71.4:9000');
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: new Headers({ Location: 'http://169.254.169.254/' }),
      });
      await checkAllContainers();
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('still calls fetch for a legitimate public agent_url', async () => {
      mockNodesWithAgentUrl('http://65.21.71.4:9000');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ status: 'healthy', containerName: 'xdc-node' }),
      });
      await checkAllContainers();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][0]).toBe('http://65.21.71.4:9000/api/health');
    });
  });

  describe('checkImageTagDrift', () => {
    it('refuses a loopback agent_url without ever calling fetch', async () => {
      mockNodesWithAgentUrl('http://127.0.0.1:9000');
      await checkImageTagDrift();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('still calls fetch for a legitimate public agent_url', async () => {
      mockNodesWithAgentUrl('http://65.21.71.4:9000');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ tag: 'xdc/geth:1' }),
      });
      await checkImageTagDrift();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][0]).toBe('http://65.21.71.4:9000/api/container/image');
    });
  });
});
