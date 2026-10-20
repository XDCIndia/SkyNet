import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { renderToString } from 'react-dom/server';
import ConnectionIndicator from '@/components/ui/ConnectionIndicator';
import { publishConnection } from '@/lib/connection-state';

afterEach(() => publishConnection(null));

describe('ConnectionIndicator', () => {
  it('renders nothing when no page holds a socket', () => {
    expect(renderToString(<ConnectionIndicator />)).toBe('');
  });
});
