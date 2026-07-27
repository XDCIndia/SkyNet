/**
 * Unit tests for the SectionLabel component (Issue #79).
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import SectionLabel from '@/components/SectionLabel';

describe('SectionLabel', () => {
  it('renders a code-comment style label', () => {
    const html = renderToStaticMarkup(<SectionLabel label="fleet overview" />);
    expect(html).toContain('fleet overview');
    expect(html).toContain('section-label');
  });

  it('preserves additional class names', () => {
    const html = renderToStaticMarkup(<SectionLabel label="nodes" className="mb-2" />);
    expect(html).toContain('mb-2');
  });
});
