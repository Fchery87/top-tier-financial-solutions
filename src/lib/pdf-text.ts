import { readFile } from 'node:fs/promises';
import path from 'node:path';
import fontkit from '@pdf-lib/fontkit';
import { StandardFonts, type PDFDocument, type PDFFont } from 'pdf-lib';
import { logServerEvent } from '@/lib/server-logger';

/**
 * The font every packet page is printed in. Liberation Sans has the letter widths of Helvetica, so lines and address
 * windows stay where they were, and it draws Latin, Greek and Cyrillic names exactly.
 */
const FONT_FILE = path.join(process.cwd(), 'src', 'fonts', 'pdf', 'LiberationSans-Regular.ttf');
let fontBytes: Promise<Buffer> | null = null;

/** Embeds only the characters used. Without the font file it falls back to Helvetica, and `winAnsiSafe` spells names plainly. */
export async function embedPacketFont(pdf: PDFDocument): Promise<PDFFont> {
  try {
    const bytes = await (fontBytes ??= readFile(FONT_FILE));
    pdf.registerFontkit(fontkit);
    return await pdf.embedFont(bytes, { subset: true });
  } catch (error) {
    fontBytes = null;
    logServerEvent({ level: 'error', event: 'pdf_font_unavailable', error });
    return pdf.embedFont(StandardFonts.Helvetica);
  }
}

/**
 * Letters that have no decomposition to a base letter, for a font that cannot draw them. Helvetica draws only WinAnsi
 * characters and throws on the rest; the packet font leaves out scripts such as Chinese.
 */
const LATIN_FALLBACKS: Record<string, string> = {
  Ł: 'L', ł: 'l', Đ: 'D', đ: 'd', Ħ: 'H', ħ: 'h', ı: 'i', ĸ: 'k', Ŀ: 'L', ŀ: 'l', Ŧ: 'T', ŧ: 't',
  ẞ: 'SS', Þ: 'TH', þ: 'th', Ə: 'E', ə: 'e', Ƶ: 'Z', ƶ: 'z', Ŋ: 'N', ŋ: 'n',
};

/** The font has Hebrew letters, but pdf-lib draws every line left to right, so a right-to-left name would come out reversed. */
const RIGHT_TO_LEFT = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;

/**
 * Text the given font can draw and measure. Characters it has are kept; the rest get NFKD normalisation with the combining marks dropped (so
 * "ó" and "İ" survive as "o" and "I" when needed), the explicit mappings above, and "?" for anything that still has
 * no form in the font. This is for PDF rendering only; the stored and JSON text keeps the exact characters.
 */
export function winAnsiSafe(font: PDFFont, text: string): string {
  const characters = new Set(font.getCharacterSet());
  const drawable = (char: string) => characters.has(char.codePointAt(0) as number) && !RIGHT_TO_LEFT.test(char);
  let safe = '';
  // Compose first so a decomposed accent ("e" + U+0301) becomes one WinAnsi character where one exists.
  for (const char of text.normalize('NFC')) {
    // Zero-width spaces and direction marks are invisible; the font would print some of them as a gap.
    if (/\p{Cf}/u.test(char)) continue;
    if (char === '\n' || char === '\r' || char === '\t' || drawable(char)) {
      safe += char;
      continue;
    }
    const mapped = LATIN_FALLBACKS[char];
    if (mapped) {
      safe += mapped;
      continue;
    }
    const base = char.normalize('NFKD').replace(/\p{M}/gu, '');
    // A lone combining mark with no base letter is dropped rather than printed as "?".
    if (!base && /^\p{M}+$/u.test(char)) continue;
    safe += base && [...base].every(drawable) ? base : '?';
  }
  return safe;
}
