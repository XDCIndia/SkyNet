/**
 * Unit tests for components/ErrorDisplay.tsx (#160).
 * No DOM renderer in this suite — markup is verified via react-dom/server.
 */
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ErrorDisplay, toErrorState } from '@/components/ErrorDisplay';
import { ApiRequestError } from '@/lib/api-client';

function render(props: Parameters<typeof ErrorDisplay>[0]): string {
  return renderToStaticMarkup(createElement(ErrorDisplay, props));
}

describe('toErrorState', () => {
  it('passes plain ApiErrorState objects through', () => {
    expect(toErrorState({ message: 'nope', code: 'SERVER_ERROR', retryable: false })).toEqual({
      message: 'nope',
      code: 'SERVER_ERROR',
      retryable: false,
    });
  });

  it('classifies raw network TypeErrors', () => {
    expect(toErrorState(new TypeError('fetch failed')).code).toBe('NETWORK_ERROR');
  });

  it('classifies strings as retryable unknown errors', () => {
    expect(toErrorState('boom')).toEqual({ message: 'boom', retryable: true });
  });
});

describe('ErrorDisplay', () => {
  it('differentiates network errors', () => {
    const html = render({ error: new TypeError('fetch failed'), onRetry: () => {} });
    expect(html).toContain('Connection problem');
    expect(html).toContain('Could not reach the server');
    expect(html).toContain('Retry');
  });

  it('differentiates auth errors and hides retry', () => {
    const html = render({
      error: new ApiRequestError({
        message: 'Your session has expired or lacks permission. Please sign in again.',
        code: 'AUTH_ERROR',
        retryable: false,
      }),
      onRetry: () => {},
    });
    expect(html).toContain('Session expired');
    expect(html).toContain('sign in again');
    // Auth failures are not retryable — no retry action is offered.
    expect(html).not.toContain('Retry');
  });

  it('differentiates timeouts', () => {
    const timeout = new Error('timed out');
    timeout.name = 'TimeoutError';
    const html = render({ error: timeout, onRetry: () => {} });
    expect(html).toContain('Request timed out');
    expect(html).toContain('Retry');
  });

  it('differentiates server errors', () => {
    const html = render({
      error: { message: 'The server encountered an error (HTTP 500). Please try again.', code: 'SERVER_ERROR', retryable: true },
      onRetry: () => {},
    });
    expect(html).toContain('Server error');
    expect(html).toContain('HTTP 500');
    expect(html).toContain('Retry');
  });

  it('falls back to a generic title for uncategorized errors', () => {
    const html = render({ error: new Error('weird'), onRetry: () => {} });
    expect(html).toContain('Something went wrong');
  });

  it('honors a title override and retry label', () => {
    const html = render({
      error: new TypeError('fetch failed'),
      title: 'Peers failed to load',
      retryLabel: 'Try again',
      onRetry: () => {},
    });
    expect(html).toContain('Peers failed to load');
    expect(html).toContain('Try again');
  });

  it('renders the compact variant with hint and without a heading', () => {
    const html = render({
      error: new TypeError('fetch failed'),
      compact: true,
      hint: 'Retrying automatically.',
      onRetry: () => {},
    });
    expect(html).toContain('Could not reach the server');
    expect(html).toContain('Retrying automatically.');
    expect(html).not.toContain('Connection problem');
  });

  it('omits the retry action when no handler is provided', () => {
    const html = render({ error: new TypeError('fetch failed') });
    expect(html).not.toContain('Retry');
  });
});
