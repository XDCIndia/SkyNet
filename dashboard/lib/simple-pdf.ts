/**
 * Minimal text-only PDF generator (PDF 1.4, built-in Helvetica).
 * Enough for accountant-ready reward summaries without adding a dependency.
 */

function escapePdfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

const LINES_PER_PAGE = 46;
const LINE_HEIGHT = 14;
const TOP_MARGIN = 770;
const LEFT_MARGIN = 50;
const FONT_SIZE = 10;

/**
 * Build a multi-page text PDF. First line of `lines` is rendered as a title
 * (larger font). Returns the raw PDF as a Buffer.
 */
export function buildTextPdf(lines: string[]): Buffer {
  const pages: string[][] = [];
  for (let i = 0; i < lines.length; i += LINES_PER_PAGE) {
    pages.push(lines.slice(i, i + LINES_PER_PAGE));
  }
  if (pages.length === 0) pages.push(['(empty)']);

  const objects: string[] = [];
  const pageRefs: number[] = [];

  // Object numbering: 1=catalog, 2=pages, 3=font, then per-page (page, content)
  const pageObjId = (i: number) => 4 + i * 2;
  const contentObjId = (i: number) => 5 + i * 2;

  objects[1] = `<< /Type /Catalog /Pages 2 0 R >>`;
  objects[3] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`;

  pages.forEach((pageLines, i) => {
    pageRefs.push(pageObjId(i));

    const content = pageLines
      .map((line, idx) => {
        const isTitle = i === 0 && idx === 0;
        const size = isTitle ? FONT_SIZE + 4 : FONT_SIZE;
        const y = TOP_MARGIN - idx * (isTitle ? LINE_HEIGHT * 2 : LINE_HEIGHT);
        return `BT /F1 ${size} Tf ${LEFT_MARGIN} ${y} Td (${escapePdfText(line)}) Tj ET`;
      })
      .join('\n');

    objects[pageObjId(i)] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId(i)} 0 R >>`;
    objects[contentObjId(i)] =
      `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`;
  });

  objects[2] = `<< /Type /Pages /Kids [${pageRefs.map((r) => `${r} 0 R`).join(' ')}] /Count ${pageRefs.length} >>`;

  // Assemble
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  const maxId = 3 + pages.length * 2;

  for (let id = 1; id <= maxId; id++) {
    offsets[id] = Buffer.byteLength(pdf);
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }

  const xrefStart = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${maxId + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let id = 1; id <= maxId; id++) {
    pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;

  return Buffer.from(pdf, 'binary');
}
