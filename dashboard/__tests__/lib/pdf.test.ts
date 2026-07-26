import { describe, it, expect } from 'vitest';
import { buildTextPdf, escapePdfText, paginateLines } from '@/lib/pdf';

describe('pdf: escapePdfText', () => {
  it('escapes parens and backslashes', () => {
    expect(escapePdfText('a(b)c')).toBe('a\\(b\\)c');
    expect(escapePdfText('a\\b')).toBe('a\\\\b');
  });

  it('replaces non-latin1 characters instead of corrupting the file', () => {
    expect(escapePdfText('xdc…“quote”')).toBe('xdc??quote?');
  });

  it('truncates absurdly long lines', () => {
    expect(escapePdfText('x'.repeat(500))).toHaveLength(200);
  });
});

describe('pdf: paginateLines', () => {
  it('splits lines into fixed-size pages', () => {
    const pages = paginateLines(['a', 'b', 'c', 'd', 'e'], 2);
    expect(pages).toEqual([['a', 'b'], ['c', 'd'], ['e']]);
  });

  it('always returns at least one page', () => {
    expect(paginateLines([], 10)).toEqual([[]]);
  });
});

describe('pdf: buildTextPdf', () => {
  it('emits a structurally valid single-page PDF', () => {
    const pdf = buildTextPdf([['hello', 'world']]);
    const text = pdf.toString('latin1');

    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text).toContain('/Type /Catalog');
    expect(text).toContain('/Type /Pages');
    expect(text).toContain('/Count 1');
    expect(text).toContain('/BaseFont /Courier');
    expect(text).toContain('(hello) Tj');
    expect(text).toContain('(world) Tj');
    expect(text).toContain('xref');
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
  });

  it('emits one /Page object per input page and a correct xref', () => {
    const pdf = buildTextPdf([['p1'], ['p2'], ['p3']]);
    const text = pdf.toString('latin1');

    expect(text).toContain('/Count 3');
    const pageCount = (text.match(/\/Type \/Page[^s]/g) ?? []).length;
    expect(pageCount).toBe(3);

    // startxref must point at the literal "xref" keyword
    const startxref = Number(text.match(/startxref\n(\d+)/)?.[1]);
    expect(pdf.subarray(startxref, startxref + 4).toString('latin1')).toBe('xref');
  });

  it('handles an empty document and empty pages', () => {
    const pdf = buildTextPdf([]);
    const text = pdf.toString('latin1');
    expect(text).toContain('/Count 1');
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
  });

  it('escapes hostile text inside content streams', () => {
    const pdf = buildTextPdf([['100% (evil) \\ injection']]);
    const text = pdf.toString('latin1');
    expect(text).toContain('(100% \\(evil\\) \\\\ injection) Tj');
  });
});
