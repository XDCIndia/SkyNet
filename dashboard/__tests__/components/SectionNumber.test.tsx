/**
 * Unit tests for the SectionNumber component (Issue #79).
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import SectionNumber from '@/components/SectionNumber';

describe('SectionNumber', () => {
  it('renders a zero-padded ghost number', () => {
    const html = renderToStaticMarkup(<SectionNumber number={3} />);
    expect(html).toContain('03');
    expect(html).toContain('sec-num');
    expect(html).toContain('aria-hidden');
  });

  it('renders a two-digit number without extra padding', () => {
    const html = renderToStaticMarkup(<SectionNumber number={12} />);
    expect(html).toContain('12');
  });

  it('preserves additional class names', () => {
    const html = renderToStaticMarkup(<SectionNumber number={1} className="right-0" />);
    expect(html).toContain('right-0');
  });
});
