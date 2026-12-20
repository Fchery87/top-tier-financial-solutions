// PDF text extraction with pdf-parse v2.
// The pdf.js worker is set explicitly from the 'pdf-parse/worker' entry (once per process) so the
// worker source does not depend on how the bundler or the runtime resolves it.

export const SCANNED_PDF_UNSUPPORTED = 'SCANNED_PDF_UNSUPPORTED';

/** The PDF has no extractable text (an image-only scan or an empty file). */
export class ScannedPdfError extends Error {
  readonly code = SCANNED_PDF_UNSUPPORTED;
  constructor() {
    super('This PDF has no readable text. Scanned or image-only PDFs are not supported; upload the HTML or a text PDF.');
    this.name = 'ScannedPdfError';
  }
}

export const PDF_TOO_MANY_PAGES = 'PDF_TOO_MANY_PAGES';
/** A credit report is dozens of pages; a larger file is refused before any text is extracted. */
export const MAX_PDF_PAGES = 500;

/** The PDF has more pages than a credit report can have. */
export class PdfTooLargeError extends Error {
  readonly code = PDF_TOO_MANY_PAGES;
  constructor(readonly pages: number) {
    super(`This PDF has ${pages} pages, more than the ${MAX_PDF_PAGES} allowed for a credit report. Upload the report itself, or the HTML version.`);
    this.name = 'PdfTooLargeError';
  }
}

// Fewer readable characters than this means the PDF holds no real report text.
const MIN_TEXT_CHARACTERS = 50;

export interface PdfText {
  text: string;
  pages: number;
}

let workerConfigured = false;

function loadPdfParse(): typeof import('pdf-parse') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pdfParse = require('pdf-parse') as typeof import('pdf-parse');
  if (!workerConfigured) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const worker = require('pdf-parse/worker') as typeof import('pdf-parse/worker');
    pdfParse.PDFParse.setWorker(worker.getData());
    workerConfigured = true;
  }
  return pdfParse;
}

export async function extractPdfText(buffer: Buffer): Promise<PdfText> {
  const { PDFParse } = loadPdfParse();
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    // The page count comes from the document header, before any page text is read.
    // getInfo also reads metadata and outlines; a broken outline must not refuse a readable PDF.
    const total = await parser.getInfo().then((info) => info.total, () => undefined);
    if (total !== undefined && total > MAX_PDF_PAGES) throw new PdfTooLargeError(total);
    // No page markers: they would read as report text.
    const result = await parser.getText({ pageJoiner: '' });
    const text = result.text ?? '';
    if (text.replace(/\s+/g, '').length < MIN_TEXT_CHARACTERS) throw new ScannedPdfError();
    return { text, pages: result.total };
  } finally {
    await parser.destroy();
  }
}
