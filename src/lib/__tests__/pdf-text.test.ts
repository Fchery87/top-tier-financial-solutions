import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { winAnsiSafe } from '@/lib/pdf-text';
import { renderPackets } from '@/lib/mail-dispatch/pdf';
import { renderCfpbEvidenceBundle } from '@/lib/cfpb-packets/pdf';

async function helvetica() {
  const pdf = await PDFDocument.create();
  return pdf.embedFont(StandardFonts.Helvetica);
}

describe('winAnsiSafe', () => {
  it('maps Latin letters outside WinAnsi to an encodable form and the rest to a question mark', async () => {
    const font = await helvetica();
    expect(winAnsiSafe(font, 'ABC Łódź Bank')).toBe('ABC Lódz Bank');
    expect(winAnsiSafe(font, 'Đorđe ł Ø ø ß')).toBe('Dorde l Ø ø ß');
    expect(winAnsiSafe(font, 'Kraków Çelik İstanbul')).toBe('Kraków Çelik Istanbul');
    expect(winAnsiSafe(font, 'Bank 銀行 ✓')).toBe('Bank ?? ?');
  });

  it('composes decomposed accents instead of printing a question mark', async () => {
    const font = await helvetica();
    expect(winAnsiSafe(font, 'Jose\u0301 Mun\u0303oz')).toBe('José Muñoz');
    expect(winAnsiSafe(font, 'L\u0301o\u0301dz\u0301')).toBe('Lódz');
    expect(winAnsiSafe(font, 'a\u0301\u0328')).not.toContain('?');
  });

  it('keeps line breaks and ordinary text, and its output is always drawable and measurable', async () => {
    const font = await helvetica();
    const text = 'Line one\nŁódź — “quoted” €5\t∑ 𝒳';
    const safe = winAnsiSafe(font, text);
    expect(safe.split('\n')).toHaveLength(2);
    expect(() => font.widthOfTextAtSize(safe.replace(/[\t\n]/g, ' '), 10)).not.toThrow();
  });
});

describe('PDF rendering with a name Helvetica cannot encode', () => {
  it('renders a CFPB bundle for "ABC Łódź Bank" without throwing', async () => {
    const bytes = await renderCfpbEvidenceBundle({
      narrative: 'The complaint concerns ABC Łódź Bank (銀行).',
      letters: [{ disputeId: 'd-1', text: 'Dear ABC Łódź Bank,\nPlease correct this.' }],
      files: [],
    });
    expect(bytes.byteLength).toBeGreaterThan(100);
  });

  it('renders a mail-dispatch packet addressed to "ABC Łódź Bank" without a printability issue', async () => {
    const result = await renderPackets([{
      id: 'p-1', sender: 'Pat Doe\n123 St\nAustin TX 78701', recipient: 'ABC Łódź Bank\nPO Box 1\nAllen TX 75013', letter: 'Re: ABC Łódź Bank\nPlease correct.', files: [],
    }], false);
    expect('issues' in result).toBe(false);
  });
});
