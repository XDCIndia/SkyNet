/**
 * Regression test for #1073: the "Share card" link in
 * components/scorecard/ShareButtons.tsx derived its href from
 * `window.location`, which is `undefined` during server render. The
 * server-rendered markup (what crawlers and a user clicking before
 * hydration completes actually see) shipped `href=""`.
 *
 * The fix derives the href from the `address` prop, which is available on
 * both server and client, so the link is correct from the very first paint.
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

vi.mock('next-themes', () => ({
  useTheme: () => ({ theme: 'dark', resolvedTheme: 'dark', setTheme: vi.fn() }),
}));

import ShareButtons from '@/components/scorecard/ShareButtons';

const ADDRESS = '0x41d234aed047d705c1ce8debec3b9305d2ed4420';

describe('ShareButtons "Share card" href (#1073)', () => {
  it('renders a non-empty href pointing at the opengraph-image route on the server (no window)', () => {
    const html = renderToString(
      <ShareButtons address={ADDRESS} xdcAddress={ADDRESS} composite={87.4} status="active" />
    );

    // Must NOT ship an empty href — that reloads the page / does nothing.
    expect(html).not.toContain('href=""');
    expect(html).toContain(`href="/validator/${ADDRESS}/scorecard/opengraph-image"`);
  });

  it('builds the href from the address prop regardless of the current window location', () => {
    const html = renderToString(
      <ShareButtons address={ADDRESS} xdcAddress={ADDRESS} composite={42} status="standby" />
    );

    expect(html).toContain(`/validator/${ADDRESS}/scorecard/opengraph-image`);
  });
});
