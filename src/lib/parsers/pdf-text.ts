// PDF text extraction with pdf-parse v2.
// The worker entry is required before pdf-parse so serverless bundles (Vercel) include the pdf.js worker.

export const SCANNED_PDF_UNSUPPORTED = 'SCANNED_PDF_UNSUPPORTED';

/** The PDF has no extractable text (an image-only scan or an empty file). */
export class ScannedPdfError extends Error {
  readonly code = SCANNED_PDF_UNSUPPORTED;
  constructor() {
    super('This PDF has no readable text. Scanned or image-only PDFs are not supported; upload the HTML or a text PDF.');
    this.name = 'ScannedPdfError';
  }
}

// Fewer readable characters than this means the PDF holds no real report text.
const MIN_TEXT_CHARACTERS = 50;

export interface PdfText {
  text: string;
  pages: number;
}

export async function extractPdfText(buffer: Buffer): Promise<PdfText> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('pdf-parse/worker');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { PDFParse } = require('pdf-parse') as typeof import('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    // No page markers: they would read as report text.
    const result = await parser.getText({ pageJoiner: '' });
    const text = result.text ?? '';
    if (text.replace(/\s+/g, '').length < MIN_TEXT_CHARACTERS) throw new ScannedPdfError();
    return { text, pages: result.total };
  } finally {
    await parser.destroy();
  }
}
