/**
 * Unit tests for components/ErrorBoundary.tsx (#160).
 * No DOM renderer in this suite — children render is verified via
 * react-dom/server, and the fallback path is exercised by driving the
 * class API directly (error boundaries don't run under SSR).
 */
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ErrorBoundary } from '@/components/ErrorBoundary';

describe('ErrorBoundary', () => {
  it('renders children when there is no error', () => {
    const html = renderToStaticMarkup(
      createElement(ErrorBoundary, { children: createElement('p', null, 'panel content') })
    );
    expect(html).toContain('panel content');
  });

  it('derives error state from a caught error', () => {
    const error = new Error('render exploded');
    expect(ErrorBoundary.getDerivedStateFromError(error)).toEqual({ error, reloading: false });
  });

  it('renders a recovery card with retry when an error is caught', () => {
    const boundary = new ErrorBoundary({ children: null, section: 'Database panel' });
    boundary.state = { error: new Error('render exploded'), reloading: false };
    const html = renderToStaticMarkup(createElement('div', null, boundary.render()));
    expect(html).toContain('Database panel failed to load');
    expect(html).toContain('Retry');
    // Internal error details are not leaked to the user
    expect(html).not.toContain('render exploded');
  });

  it('uses a custom fallback when provided', () => {
    const boundary = new ErrorBoundary({
      children: null,
      fallback: (error) => createElement('span', null, `custom: ${error.message}`),
    });
    boundary.state = { error: new Error('boom'), reloading: false };
    const html = renderToStaticMarkup(createElement('div', null, boundary.render()));
    expect(html).toContain('custom: boom');
  });
});
