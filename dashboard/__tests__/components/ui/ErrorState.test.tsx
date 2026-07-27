/**
 * Unit tests for the ErrorState component used by v2 fetch-error pages.
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ErrorState } from '@/components/ui';

describe('ErrorState', () => {
  it('renders the default title and message', () => {
    const html = renderToStaticMarkup(<ErrorState message="Something failed" />);
    expect(html).toContain('Something went wrong');
    expect(html).toContain('Something failed');
  });

  it('renders a custom title when provided', () => {
    const html = renderToStaticMarkup(
      <ErrorState title="Unable to load nodes" message="Request timed out" />,
    );
    expect(html).toContain('Unable to load nodes');
    expect(html).toContain('Request timed out');
  });

  it('renders a retry button when onRetry is provided', () => {
    const onRetry = vi.fn();
    const html = renderToStaticMarkup(
      <ErrorState title="Error" message="Try again" onRetry={onRetry} />,
    );
    expect(html).toContain('Retry');
  });

  it('does not render a retry button when onRetry is omitted', () => {
    const html = renderToStaticMarkup(<ErrorState message="No retry" />);
    expect(html).not.toContain('Retry');
  });
});
