/**
 * Unit tests for components/ErrorFallback.tsx (#378).
 * No DOM renderer in this suite, so the fallback is rendered via
 * react-dom/server — enough to verify the recovery UI contract.
 */
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ErrorFallback } from '@/components/ErrorFallback';

describe('ErrorFallback', () => {
  it('renders a user-friendly message and hides error details by default', () => {
    const html = renderToStaticMarkup(
      createElement(ErrorFallback, { error: new Error('boom') })
    );
    expect(html).toContain('Something went wrong');
    expect(html).not.toContain('boom');
  });

  it('surfaces the error message in development', () => {
    const prev = process.env.NODE_ENV;
    (process.env as Record<string, string | undefined>).NODE_ENV = 'development';
    try {
      const html = renderToStaticMarkup(
        createElement(ErrorFallback, { error: new Error('boom') })
      );
      expect(html).toContain('boom');
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = prev;
    }
  });

  it('shows the Next.js error digest when provided', () => {
    const html = renderToStaticMarkup(
      createElement(ErrorFallback, { digest: 'abc123' })
    );
    expect(html).toContain('abc123');
  });

  it('renders a recovery button only when onReset is provided', () => {
    const withReset = renderToStaticMarkup(
      createElement(ErrorFallback, { onReset: () => {} })
    );
    expect(withReset).toContain('Try again');

    const withoutReset = renderToStaticMarkup(createElement(ErrorFallback, {}));
    expect(withoutReset).not.toContain('Try again');
  });
});
