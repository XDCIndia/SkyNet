/**
 * Unit tests for the ChunkLoadError recovery added to
 * components/ErrorBoundary.tsx (#776).
 *
 * Same convention as error-boundary.test.tsx: no DOM renderer in this
 * suite. Lifecycle methods (getDerivedStateFromError, componentDidCatch,
 * componentDidMount) are invoked directly, and `window`/`sessionStorage`
 * are stubbed via vi.stubGlobal since the vitest environment is `node`.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ErrorBoundary,
  isChunkLoadError,
  reloadOnceForChunkError,
  CHUNK_RELOAD_FLAG,
} from '@/components/ErrorBoundary';

function createSessionStorageStub(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: vi.fn((key: string) => (store.has(key) ? (store.get(key) as string) : null)),
    setItem: vi.fn((key: string, value: string) => {
      store.set(key, value);
    }),
    removeItem: vi.fn((key: string) => {
      store.delete(key);
    }),
  };
}

function stubWindow(sessionStorage = createSessionStorageStub()) {
  const reload = vi.fn();
  vi.stubGlobal('window', { sessionStorage, location: { reload } });
  return { sessionStorage, reload };
}

describe('ErrorBoundary ChunkLoadError detection', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('detects a ChunkLoadError by its name', () => {
    const error = new Error('Loading chunk 8236 failed.');
    error.name = 'ChunkLoadError';
    expect(isChunkLoadError(error)).toBe(true);
  });

  it('detects a chunk error by message text even with a generic name', () => {
    expect(isChunkLoadError(new Error('Loading chunk 8236 failed.'))).toBe(true);
    expect(
      isChunkLoadError(new Error('Failed to fetch dynamically imported module: /x.js'))
    ).toBe(true);
  });

  it('does not classify an unrelated error as a chunk error', () => {
    expect(isChunkLoadError(new Error('Cannot read properties of undefined'))).toBe(false);
  });

  it('SSR-safe: reloadOnceForChunkError is a no-op without a window', () => {
    // No vi.stubGlobal('window', ...) here — window is whatever the node
    // test environment provides (undefined in this project's config).
    const error = new Error('Loading chunk 1 failed.');
    expect(() => reloadOnceForChunkError(error)).not.toThrow();
  });
});

describe('ErrorBoundary render behaviour on ChunkLoadError', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reloads exactly once and renders a quiet recovery state for a ChunkLoadError', () => {
    const { reload } = stubWindow();
    const error = new Error('Loading chunk 8236 failed.');
    error.name = 'ChunkLoadError';

    const boundary = new ErrorBoundary({ children: null });
    boundary.state = ErrorBoundary.getDerivedStateFromError(error);
    boundary.componentDidCatch(error, { componentStack: '' });

    expect(reload).toHaveBeenCalledTimes(1);

    const html = renderToStaticMarkup(createElement('div', null, boundary.render()));
    expect(html).not.toContain('Something went wrong');
  });

  it('reloads for a chunk error detected only by message text', () => {
    const { reload } = stubWindow();
    const error = new Error('Failed to fetch dynamically imported module: /_next/static/chunks/x.js');

    const boundary = new ErrorBoundary({ children: null });
    boundary.state = ErrorBoundary.getDerivedStateFromError(error);
    boundary.componentDidCatch(error, { componentStack: '' });

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload and renders the normal fallback for a non-chunk error', () => {
    const { reload } = stubWindow();
    const error = new Error('render exploded');

    const boundary = new ErrorBoundary({ children: null, section: 'Database panel' });
    boundary.state = ErrorBoundary.getDerivedStateFromError(error);
    boundary.componentDidCatch(error, { componentStack: '' });

    expect(reload).not.toHaveBeenCalled();

    const html = renderToStaticMarkup(createElement('div', null, boundary.render()));
    expect(html).toContain('Database panel failed to load');
  });

  it('does not reload a second time once the sessionStorage guard is set', () => {
    const { reload, sessionStorage } = stubWindow(createSessionStorageStub({ [CHUNK_RELOAD_FLAG]: '1' }));
    const error = new Error('Loading chunk 42 failed.');
    error.name = 'ChunkLoadError';

    const boundary = new ErrorBoundary({ children: null });
    boundary.state = ErrorBoundary.getDerivedStateFromError(error);
    boundary.componentDidCatch(error, { componentStack: '' });

    expect(reload).not.toHaveBeenCalled();
    // The guard read the existing flag rather than clearing/re-setting it.
    expect(sessionStorage.getItem(CHUNK_RELOAD_FLAG)).toBe('1');

    // Falls through to the normal, non-quiet fallback UI.
    const html = renderToStaticMarkup(createElement('div', null, boundary.render()));
    expect(html).toContain('Something went wrong');
  });

  it('clears the reload guard on a healthy mount', () => {
    const { sessionStorage } = stubWindow(createSessionStorageStub({ [CHUNK_RELOAD_FLAG]: '1' }));

    const boundary = new ErrorBoundary({ children: null });
    // state.error is already null (the default), i.e. a healthy mount.
    boundary.componentDidMount();

    expect(sessionStorage.removeItem).toHaveBeenCalledWith(CHUNK_RELOAD_FLAG);
    expect(sessionStorage.getItem(CHUNK_RELOAD_FLAG)).toBeNull();
  });

  it('does not clear the reload guard when mounting straight into an error state', () => {
    const { sessionStorage } = stubWindow(createSessionStorageStub({ [CHUNK_RELOAD_FLAG]: '1' }));
    const error = new Error('Loading chunk 42 failed.');
    error.name = 'ChunkLoadError';

    const boundary = new ErrorBoundary({ children: null });
    boundary.state = ErrorBoundary.getDerivedStateFromError(error);
    boundary.componentDidMount();

    expect(sessionStorage.removeItem).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(CHUNK_RELOAD_FLAG)).toBe('1');
  });
});
