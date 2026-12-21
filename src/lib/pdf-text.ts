import type { PDFFont } from 'pdf-lib';

/**
 * Letters outside WinAnsi that have no decomposition to a base letter. A standard PDF font (Helvetica) can draw only
 * WinAnsi characters and throws on the rest, so text bound for a PDF page is mapped to a plain-Latin spelling first.
 */
const LATIN_FALLBACKS: Record<string, string> = {
  Ł: 'L', ł: 'l', Đ: 'D', đ: 'd', Ħ: 'H', ħ: 'h', ı: 'i', ĸ: 'k', Ŀ: 'L', ŀ: 'l', Ŧ: 'T', ŧ: 't',
  ẞ: 'SS', Þ: 'TH', þ: 'th', Ə: 'E', ə: 'e', Ƶ: 'Z', ƶ: 'z', Ŋ: 'N', ŋ: 'n',
};

/**
 * Text that a standard PDF font can draw and measure: NFKD normalisation with the combining marks dropped (so
 * "ó" and "İ" survive as "o" and "I" when needed), the explicit mappings above, and "?" for anything that still has
 * no WinAnsi form. This is for PDF rendering only; the stored and JSON text keeps the exact characters.
 */
export function winAnsiSafe(font: PDFFont, text: string): string {
  const supported = new Set(font.getCharacterSet());
  let safe = '';
  // Compose first so a decomposed accent ("e" + U+0301) becomes one WinAnsi character where one exists.
  for (const char of text.normalize('NFC')) {
    const codePoint = char.codePointAt(0) as number;
    if (char === '\n' || char === '\r' || char === '\t' || supported.has(codePoint)) {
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
    safe += base && [...base].every(part => supported.has(part.codePointAt(0) as number)) ? base : '?';
  }
  return safe;
}
