// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument, PDFFont, StandardFonts } from 'pdf-lib';
import { renderCfpbEvidenceBundle } from '@/lib/cfpb-packets/pdf';
import { renderPackets } from '@/lib/mail-dispatch/pdf';
import { PDFParse } from 'pdf-parse';
import { embedPacketFont, winAnsiSafe } from '@/lib/pdf-text';

const fs = vi.hoisted(() => ({ readFile: vi.fn() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fs.readFile.mockImplementation(actual.readFile as never);
  return { ...actual, default: actual, readFile: fs.readFile };
});

const NAMES = ['ABC Łódź Bank', 'Đorđe Şahin', 'Čapek Őrsi', 'Αθήνα Τράπεζα', 'Банк Київ', 'Office of Final Affairs'];
async function text(bytes: Uint8Array): Promise<string> {
  const parser = new PDFParse({ data: Uint8Array.from(bytes) });
  try {
    return (await parser.getText({ pageJoiner: '' })).text.replace(/\s+/g, ' ');
  } finally {
    await parser.destroy();
  }
}

describe('packet font', () => {
  afterEach(() => vi.restoreAllMocks());

  it('prints names exactly in a CFPB bundle and in a mailed letter', async () => {
    const cfpb = await text(await renderCfpbEvidenceBundle({ narrative: NAMES.join('\n'), letters: [{ disputeId: 'd-1', text: `Dear ${NAMES[0]},` }], files: [] }));
    for (const name of [...NAMES, `Dear ${NAMES[0]},`]) expect(cfpb).toContain(name);

    const mailed = await renderPackets([{ id: 'p-1', sender: 'Pat Łoś\n123 St\nAustin TX 78701', recipient: 'ABC Łódź Bank\nPO Box 1\nAllen TX 75013', letter: `Re: ${NAMES.join('\n')}`, files: [] }], true);
    if ('issues' in mailed) throw new Error(JSON.stringify(mailed.issues));
    const printed = await text(mailed.bytes);
    for (const name of ['Pat Łoś', ...NAMES]) expect(printed).toContain(name);
    // Only the characters used are embedded: the whole font is about 400 KB.
    expect(mailed.bytes.byteLength).toBeLessThan(60_000);
  });

  it('has the letter widths of Helvetica, so lines break where they did', async () => {
    const pdf = await PDFDocument.create();
    const [packet, helvetica] = [await embedPacketFont(pdf), await pdf.embedFont(StandardFonts.Helvetica)];
    for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.,;:()-/$%&') {
      expect(packet.widthOfTextAtSize(letter, 1000)).toBeCloseTo(helvetica.widthOfTextAtSize(letter, 1000), -1);
    }
  });

  it('replaces only what the font cannot draw', async () => {
    expect(await text(await renderCfpbEvidenceBundle({ narrative: 'Łódź 銀行', letters: [], files: [] }))).toContain('Łódź ??');
  });

  it('marks right-to-left letters as missing, because they would be drawn in the wrong order', async () => {
    const pdf = await PDFDocument.create();
    const font = await embedPacketFont(pdf);
    expect(winAnsiSafe(font, 'שלום abc')).toBe('???? abc');
    expect(winAnsiSafe(font, '\uFB2A abc')).toBe('? abc');
    expect(winAnsiSafe(font, 'Zero\u200Bwidth\u200E mark')).toBe('Zerowidth mark');
  });

  it('measures each character once, so a long letter does not hold up the server', async () => {
    const paragraph = 'The quick brown fox pays office fees on time. '.repeat(400);
    const layout = vi.spyOn(PDFFont.prototype, 'widthOfTextAtSize');
    const mailed = await renderPackets([{ id: 'p-1', sender: 'Pat\n123 St\nAustin TX 78701', recipient: 'Bank\nPO Box 1\nAllen TX 75013', letter: paragraph, files: [] }], false);
    if ('issues' in mailed) throw new Error(JSON.stringify(mailed.issues));
    expect(layout.mock.calls.length).toBeLessThan(200);
    expect(await text(mailed.bytes)).toContain(paragraph.trim());
  });

  it('still prints, in Helvetica, when the font file is missing', async () => {
    vi.resetModules();
    fs.readFile.mockRejectedValueOnce(new Error('ENOENT'));
    const { renderCfpbEvidenceBundle: render } = await import('@/lib/cfpb-packets/pdf');
    expect(await text(await render({ narrative: 'ABC Łódź Bank', letters: [], files: [] }))).toContain('ABC Lódz Bank');
  });
});
