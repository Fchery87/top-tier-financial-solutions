import { PDFDocument, StandardFonts, type PDFFont } from 'pdf-lib';
import { appendPdfEnclosure } from '@/lib/mail-dispatch/pdf';
import type { Enclosure } from '@/lib/mail-dispatch';

const LETTER: [number, number] = [612, 792];

function addTextPage(pdf: PDFDocument, font: PDFFont, heading: string, text: string) {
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
      await appendPdfEnclosure(pdf, file);
    } catch {
      throw new CfpbEnclosureFormatError(file.id, file.fileName);
    }
  }
  return pdf.save();
}
