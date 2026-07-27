/**
 * Smoke tests for the useDebounce hook used by v2 search inputs (#388).
 *
 * The test environment is node, so the hook is exercised through a tiny
 * component rendered with react-dom/server. This at least guards the
 * contract that the hook returns the current value on initial render and
 * accepts a custom delay.
 */
import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useDebounce } from '@/lib/hooks/useDebounce';

describe('useDebounce (#388)', () => {
  function Display({ value, delay }: { value: string; delay?: number }) {
    const debounced = useDebounce(value, delay);
    return <span>{debounced}</span>;
  }

  it('returns the input value immediately on the first render', () => {
    const html = renderToStaticMarkup(
      React.createElement(Display, { value: 'xdc' })
    );
    expect(html).toContain('xdc');
  });

  it('accepts a custom delay without throwing', () => {
    const html = renderToStaticMarkup(
      React.createElement(Display, { value: 'delayed', delay: 500 })
    );
    expect(html).toContain('delayed');
  });
});
