/**
 * Unit tests for the ScrollReveal wrapper (Issue #79).
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import ScrollReveal from '@/components/ScrollReveal';

describe('ScrollReveal', () => {
  it('renders children inside the reveal wrapper', () => {
    const html = renderToStaticMarkup(
      <ScrollReveal>
        <div data-testid="child">Hello</div>
      </ScrollReveal>,
    );
    expect(html).toContain('Hello');
    expect(html).toContain('rv');
  });

  it('applies a custom delay via inline style', () => {
    const html = renderToStaticMarkup(
      <ScrollReveal delay={0.2}>
        <span>Delayed</span>
      </ScrollReveal>,
    );
    expect(html).toContain('transition-delay:0.2s');
  });

  it('preserves additional class names', () => {
    const html = renderToStaticMarkup(
      <ScrollReveal className="extra-class">
        <span>Content</span>
      </ScrollReveal>,
    );
    expect(html).toContain('extra-class');
  });

  it('always renders a div wrapper', () => {
    const html = renderToStaticMarkup(
      <ScrollReveal>
        <span>Section</span>
      </ScrollReveal>,
    );
    expect(html).toContain('<div');
  });
});
