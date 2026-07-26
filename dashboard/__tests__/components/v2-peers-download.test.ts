/**
 * Unit tests for the static nodes download helper in app/v2/peers/page.tsx (#402).
 * The page is a client component; the download helper is exercised here with
 * stubbed DOM/URL globals (no DOM renderer in this suite).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { downloadStaticNodesJson } from '@/lib/v2-helpers';

describe('v2 peers downloadStaticNodesJson', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubDom() {
    const order: string[] = [];
    const anchor = {
      href: '',
      download: '',
      click: vi.fn(() => order.push('click')),
    };
    const createObjectURL = vi.fn(() => 'blob:mock-url');
    const revokeObjectURL = vi.fn(() => order.push('revoke'));
    vi.stubGlobal('document', { createElement: vi.fn(() => anchor) });
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    return { anchor, createObjectURL, revokeObjectURL, order };
  }

  it('revokes the object URL after the download is triggered', () => {
    const { anchor, createObjectURL, revokeObjectURL, order } = stubDom();

    downloadStaticNodesJson(['enode://abc@1.2.3.4:30303']);

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(anchor.href).toBe('blob:mock-url');
    expect(anchor.download).toBe('static-nodes.json');
    expect(anchor.click).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-url');
    expect(order).toEqual(['click', 'revoke']);
  });

  it('serializes the enodes as pretty-printed JSON', () => {
    const { createObjectURL } = stubDom();

    downloadStaticNodesJson(['enode://a', 'enode://b']);

    const call = createObjectURL.mock.calls[0];
    expect(call).toBeDefined();
    const blob = (call as unknown as [Blob])[0];
    expect(blob.type).toBe('application/json');
    return expect(blob.text()).resolves.toBe(JSON.stringify(['enode://a', 'enode://b'], null, 2));
  });
});
