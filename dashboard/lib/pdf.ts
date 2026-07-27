/**
 * Minimal dependency-free PDF text-report builder (Epic #477).
 *
 * The dashboard has no PDF library in its dependency tree. This module emits a
 * valid PDF without pulling in amcharts, pdfmake, or any other rendering
 * dependency.
 * This module emits a valid single-font PDF 1.4 document entirely by hand:
 * Courier (a core font every PDF viewer ships) for monospaced ledger-style
 * tables, uncompressed content streams, classic xref table.
 *
 * Deliberately small surface: `buildTextPdf` takes an array of pages, each
 * an array of pre-wrapped text lines. Callers own layout (column widths,
 * truncation, pagination) — this module owns only PDF syntax correctness.
 */

export interface TextPdfOptions {
  /** Page size in PDF points. Defaults to US Letter. */
  width?: number;
  height?: number;
  /** Font size in points (Courier). Default 9. */
  fontSize?: number;
  /** Left margin in points. Default 36 (0.5in). */
  marginX?: number;
  /** Top margin in points. Default 36. */
  marginY?: number;
  /** Line height in points. Defaults to fontSize + 3. */
  leading?: number;
}

const DEFAULTS = {
  width: 612, // US Letter
  height: 792,
  fontSize: 9,
  marginX: 36,
  marginY: 36,
} as const;

/** Max bytes per content line — keeps strings inside the 8-bit PDF text model. */
const MAX_LINE_CHARS = 200;

/**
 * Escape one text line for a PDF literal string. The core-14 fonts are
 * Latin-1; anything outside printable ASCII (plus common punctuation) is
 * replaced with '?' rather than risking a corrupt file.
 */
export function escapePdfText(input: string): string {
  const sanitized = input
    .slice(0, MAX_LINE_CHARS)
    .replace(/[^\x20-\x7E]/g, '?');
  return sanitized.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/** Render one page's lines into a PDF content stream. */
function buildContentStream(lines: string[], opts: Required<TextPdfOptions>): string {
  const top = opts.height - opts.marginY;
  const parts = [
    'BT',
    `/F1 ${opts.fontSize} Tf`,
    `${opts.leading} TL`,
    `1 0 0 1 ${opts.marginX} ${top} Tm`,
  ];
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) parts.push('T*');
    parts.push(`(${escapePdfText(lines[i] ?? '')}) Tj`);
  }
  parts.push('ET');
  return parts.join('\n');
}

/**
 * Build a complete PDF document from pre-laid-out pages of text lines.
 * Returns a Buffer (binary) ready for `Content-Type: application/pdf`.
 */
export function buildTextPdf(pages: string[][], options: TextPdfOptions = {}): Buffer {
  const opts: Required<TextPdfOptions> = {
    ...DEFAULTS,
    ...options,
    leading: options.leading ?? (options.fontSize ?? DEFAULTS.fontSize) + 3,
  };
  const pageList = pages.length > 0 ? pages : [[]];

  // Object numbering: 1=Catalog, 2=Pages, then per page (Page, Contents),
  // then the Font object last.
  const fontId = 3 + pageList.length * 2;
  const pageObjIds: number[] = [];
  const objects = new Map<number, string>();

  let nextId = 3;
  for (const lines of pageList) {
    const pageId = nextId++;
    const contentId = nextId++;
    pageObjIds.push(pageId);

    const stream = buildContentStream(lines, opts);
    objects.set(
      pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${opts.width} ${opts.height}] ` +
        `/Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    objects.set(
      contentId,
      `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
    );
  }
  objects.set(fontId, '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>');

  objects.set(1, '<< /Type /Catalog /Pages 2 0 R >>');
  objects.set(
    2,
    `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>`,
  );

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  const offsets: number[] = [];
  let position = chunks[0]?.length ?? 0;
  for (let id = 1; id <= fontId; id++) {
    const body = `${id} 0 obj\n${objects.get(id)}\nendobj\n`;
    offsets.push(position);
    const buf = Buffer.from(body, 'latin1');
    chunks.push(buf);
    position += buf.length;
  }

  const xrefStart = position;
  const xrefLines = [`xref`, `0 ${fontId + 1}`, '0000000000 65535 f '];
  for (let id = 1; id <= fontId; id++) {
    xrefLines.push(`${String(offsets[id - 1]).padStart(10, '0')} 00000 n `);
  }
  const trailer =
    `${xrefLines.join('\n')}\n` +
    `trailer\n<< /Size ${fontId + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(Buffer.from(trailer, 'latin1'));

  return Buffer.concat(chunks);
}

/** Split lines into pages of at most `linesPerPage` lines each. */
export function paginateLines(lines: string[], linesPerPage: number): string[][] {
  const perPage = Math.max(linesPerPage, 1);
  const pages: string[][] = [];
  for (let i = 0; i < lines.length; i += perPage) {
    pages.push(lines.slice(i, i + perPage));
  }
  return pages.length > 0 ? pages : [[]];
}
