import { describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';

const appendMock = vi.hoisted(() => ({ fail: null as unknown }));
vi.mock('@/lib/mail-dispatch/pdf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mail-dispatch/pdf')>();
  return {
    ...actual,
    appendPdfEnclosure: async (pdf: PDFDocument, file: Parameters<typeof actual.appendPdfEnclosure>[1]) => {
      if (appendMock.fail) throw appendMock.fail;
      return actual.appendPdfEnclosure(pdf, file);
    },
  };
});

import { CfpbEnclosureFormatError, isEnclosureFormatError, renderCfpbEvidenceBundle } from './pdf';

const bundle = (file: { id: string; fileName: string; bytes: Uint8Array }) =>
  renderCfpbEvidenceBundle({ narrative: 'Narrative', letters: [], files: [file] });

describe('renderCfpbEvidenceBundle enclosures', () => {
  it('embeds a valid PDF', async () => {
    appendMock.fail = null;
    const valid = await PDFDocument.create();
    valid.addPage().drawText('proof');
    const bytes = await valid.save();

    await expect(bundle({ id: 'doc', fileName: 'proof.pdf', bytes })).resolves.toBeInstanceOf(Uint8Array);
  });

  it.each([
    ['a malformed PDF', 'proof.pdf', '%PDF-1.4\n garbage that is not a document %%EOF'],
    ['a truncated PDF', 'proof.pdf', '%PDF-1.4 truncated'],
    ['a file that is not a PDF at all', 'proof.pdf', 'plain text'],
    ['an unsupported image type', 'scan.gif', 'GIF89a'],
    ['a corrupt JPEG', 'scan.jpg', 'this is not a jpeg at all, just bytes'],
    ['a corrupt PNG', 'scan.png', 'this is not a png at all, just some bytes padding'],
  ])('maps %s to a format error', async (_label, fileName, content) => {
    appendMock.fail = null;
    const error = await bundle({ id: 'doc-1', fileName, bytes: Uint8Array.from(Buffer.from(content)) }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CfpbEnclosureFormatError);
    expect(error).toMatchObject({ documentId: 'doc-1', fileName });
  });

  it('refuses a PDF over the page limit before embedding it', async () => {
    appendMock.fail = null;
    const big = await PDFDocument.create();
    for (let page = 0; page < 101; page += 1) big.addPage();
    const error = await bundle({ id: 'big', fileName: 'big.pdf', bytes: await big.save() }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CfpbEnclosureFormatError);
  });

  it('rethrows an error that is not about the file, instead of blaming it', async () => {
    const unexpected = new TypeError('Cannot read properties of undefined');
    appendMock.fail = unexpected;
    const valid = await PDFDocument.create();
    valid.addPage();

    await expect(bundle({ id: 'doc', fileName: 'proof.pdf', bytes: await valid.save() })).rejects.toBe(unexpected);
    appendMock.fail = null;
  });

  it('classifies only format failures', () => {
    expect(isEnclosureFormatError('PNG decode failed', 'scan.png')).toBe(true);
    expect(isEnclosureFormatError('some thrown string', 'proof.pdf')).toBe(false);
    expect(isEnclosureFormatError(new Error('Unsupported file'), 'a.gif')).toBe(true);
    expect(isEnclosureFormatError(new Error('ECONNRESET'), 'a.pdf')).toBe(false);
    expect(isEnclosureFormatError(new RangeError('Invalid array length'), 'a.pdf')).toBe(false);
    expect(isEnclosureFormatError(undefined, 'a.pdf')).toBe(false);
  });
});
