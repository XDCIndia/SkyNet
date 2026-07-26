import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  startVisibilityPolling,
  useVisibilityPolling,
  type VisibilitySource,
} from '@/lib/hooks/useVisibilityPolling';

function createFakeDocument(initialHidden = false) {
  const listeners = new Set<() => void>();
  const doc: VisibilitySource & {
    setHidden: (hidden: boolean) => void;
    listenerCount: () => number;
  } = {
    hidden: initialHidden,
    addEventListener: (_type: string, listener: () => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: () => void) => {
      listeners.delete(listener);
    },
    setHidden: (hidden: boolean) => {
      doc.hidden = hidden;
      listeners.forEach((l) => l());
    },
    listenerCount: () => listeners.size,
  };
  return doc;
}

describe('startVisibilityPolling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires the callback immediately on start', () => {
    const cb = vi.fn();
    const stop = startVisibilityPolling(cb, 15000, createFakeDocument());
    expect(cb).toHaveBeenCalledTimes(1);
    stop();
  });

  it('polls on the interval while the tab is visible', () => {
    const cb = vi.fn();
    const stop = startVisibilityPolling(cb, 15000, createFakeDocument());
    vi.advanceTimersByTime(45000);
    expect(cb).toHaveBeenCalledTimes(4); // initial + 3 ticks
    stop();
  });

  it('pauses polling while the tab is hidden', () => {
    const cb = vi.fn();
    const doc = createFakeDocument(true);
    const stop = startVisibilityPolling(cb, 15000, doc);
    cb.mockClear();
    vi.advanceTimersByTime(60000);
    expect(cb).not.toHaveBeenCalled();
    stop();
  });

  it('skips hidden ticks and refreshes immediately when the tab becomes visible again', () => {
    const cb = vi.fn();
    const doc = createFakeDocument();
    const stop = startVisibilityPolling(cb, 15000, doc);
    cb.mockClear();

    doc.setHidden(true);
    vi.advanceTimersByTime(45000);
    expect(cb).not.toHaveBeenCalled();

    doc.setHidden(false);
    expect(cb).toHaveBeenCalledTimes(1); // immediate refresh on return

    vi.advanceTimersByTime(15000);
    expect(cb).toHaveBeenCalledTimes(2); // interval resumes
    stop();
  });

  it('stops the interval and removes the visibility listener on stop', () => {
    const cb = vi.fn();
    const doc = createFakeDocument();
    const stop = startVisibilityPolling(cb, 15000, doc);
    cb.mockClear();

    stop();
    expect(doc.listenerCount()).toBe(0);
    vi.advanceTimersByTime(60000);
    expect(cb).not.toHaveBeenCalled();
  });
});

describe('useVisibilityPolling', () => {
  it('exports a hook function', () => {
    expect(typeof useVisibilityPolling).toBe('function');
  });
});
