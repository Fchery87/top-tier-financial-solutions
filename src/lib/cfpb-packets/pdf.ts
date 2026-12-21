import {
  CorruptPageTreeError,
  EncryptedPDFError,
  MissingCatalogError,
  MissingPDFHeaderError,
  PDFDocument,
  PDFInvalidObjectParsingError,
  PDFParsingError,
  StandardFonts,
  UnexpectedObjectTypeError,
  type PDFFont,
} from 'pdf-lib';

import { appendPdfEnclosure } from '@/lib/mail-dispatch/pdf';
import { winAnsiSafe } from '@/lib/pdf-text';
import type { Enclosure } from '@/lib/mail-dispatch';

const LETTER: [number, number] = [612, 792];

function addTextPage(pdf: PDFDocument, font: PDFFont, rawHeading: string, rawText: string) {
  // Helvetica throws on a character outside WinAnsi (a creditor name such as "Łódź"); the packet JSON keeps the exact text.
  const heading = winAnsiSafe(font, rawHeading);
  const text = winAnsiSafe(font, rawText);
  const page = pdf.addPage(LETTER);
  page.drawText(heading, { x: 54, y: 738, size: 16, font });
  let y = 708;
  let line = '';
  const print = (value: string) => {
    if (y < 54) {
      y = 738;
      pdf.addPage(LETTER).drawText(heading, { x: 54, y: 738, size: 16, font });
    }
    const target = pdf.getPages()[pdf.getPageCount() - 1];
    target.drawText(value, { x: 54, y, size: 10, font });
    y -= 14;
  };
  for (const paragraph of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (!paragraph) { print(''); continue; }
    for (const word of paragraph.split(/\s+/)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, 10) > 504) {
        print(line);
        line = word;
      } else line = next;
    }
    print(line);
    line = '';
  }
}

const FORMAT_MESSAGE = /^(Failed to parse PDF|Truncated PDF|Invalid (page|rotation|PNG|JPEG)|Oversized PNG|Unsupported file|SOI not found in JPEG|Unknown (JPEG|PNG))/i;

/**
 * Whether embedding failed because the file is not a readable PDF, PNG or JPEG: our own format checks, pdf-lib's
 * PDF parse and structure errors, and the image decoders (the PNG decoder throws plain strings).
 */
export function isEnclosureFormatError(error: unknown, fileName: string): boolean {
  // The PNG decoder throws plain strings; any other thrown string is not a format error.
  if (typeof error === 'string') return /\.png$/i.test(fileName);
  if (!(error instanceof Error)) return false;
  if (
    error instanceof PDFParsingError
    || error instanceof PDFInvalidObjectParsingError
    || error instanceof UnexpectedObjectTypeError
    || error instanceof EncryptedPDFError
    || error instanceof MissingPDFHeaderError
    || error instanceof MissingCatalogError
    || error instanceof CorruptPageTreeError
  ) return true;
  return FORMAT_MESSAGE.test(error.message);
}

/** An enclosure the bundle cannot embed (not a readable PDF, PNG or JPEG). */
export class CfpbEnclosureFormatError extends Error {
  constructor(readonly documentId: string, readonly fileName: string) {
    super('An evidence file is not in a supported format');
  }
}

export async function renderCfpbEvidenceBundle(input: {
  narrative: string;
  letters: Array<{ disputeId: string; text: string }>;
  files: Enclosure[];
}): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  addTextPage(pdf, font, 'CFPB Regulator Complaint Packet', input.narrative);
  for (const letter of input.letters) addTextPage(pdf, font, `Prior Dispute Letter — ${letter.disputeId}`, letter.text);
  for (const file of input.files) {
    try {
      // pdf-lib sometimes fails on garbage with a bare TypeError, so any failure to parse the PDF is the file's.
      if (/\.pdf$/i.test(file.fileName)) {
        try {
          const source = await PDFDocument.load(file.bytes, { throwOnInvalidObject: true });
          // The same page limit as the embed step.
          if (!source.getPageCount() || source.getPageCount() > 100) throw new Error('Invalid page count');
          source.getForm().getFields();
        } catch {
          throw new CfpbEnclosureFormatError(file.id, file.fileName);
        }
      }
      await appendPdfEnclosure(pdf, file);
    } catch (error) {
      // Only a file the bundle cannot read is the file's fault (422); anything else is ours and propagates.
      if (error instanceof CfpbEnclosureFormatError) throw error;
      if (isEnclosureFormatError(error, file.fileName)) throw new CfpbEnclosureFormatError(file.id, file.fileName);
      throw error;
    }
  }
  return pdf.save();
}
