// @vitest-environment node
import { expect, it } from 'vitest';
import { PDFDocument, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { resolveConnector } from './index';

const packet = { id: 'one', sender: 'Pat Doe\n123 St\nAustin TX 78701', recipient: 'Experian\nPO Box 4500\nAllen TX 75013', letter: 'Please investigate.', files: [] };

it.each(['lob','postgrid','docupost','letterstream','constructor'])('refuses %s', id => {
  expect(resolveConnector(id)).toEqual({ code: 'CONNECTOR_NOT_CONFIGURED' });
});

it('prints Letter pages and stamps every draft page including merged enclosures', async () => {
  const source = await PDFDocument.create();
  source.addPage().drawText('evidence');
  source.addPage();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const connector = resolveConnector();
  if ('code' in connector) throw Error(connector.code);
  expect(connector.id).toBe('manual_pdf');
  const jpg = Buffer.from('/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKpAB//Z', 'base64');
  const result = await connector.dispatch([{ ...packet, files: [
    { id: 'photo', fileName: 'photo.jpeg', bytes: jpg },
    { id: 'id', fileName: 'id.png', bytes: png }, { id: 'poa', fileName: 'bill.pdf', bytes: await source.save() },
  ] }], true);
  if ('issues' in result) throw Error(JSON.stringify(result.issues));
  expect(Buffer.from(result.bytes.slice(0,5)).toString()).toBe('%PDF-');
  const pdf = await PDFDocument.load(result.bytes);
  expect(pdf.getPageCount()).toBe(5);
  for (const page of pdf.getPages()) {
    expect(page.getSize()).toEqual({ width: 612, height: 792 });
    const stream = page.node.normalizedEntries().Contents;
    if (!stream) throw Error('Missing page content');
    const commands = stream.asArray().map(ref => pdf.context.lookup(ref)).filter((s): s is PDFRawStream => s instanceof PDFRawStream).map(s => Buffer.from(decodePDFRawStream(s).decode()).toString()).join('');
    expect(commands).toContain(Buffer.from('DRAFT - DO NOT MAIL').toString('hex').toUpperCase());
  }
});

it('refuses the entire bundle and identifies every incompatible file', async () => {
  const connector = resolveConnector();
  if ('code' in connector) throw Error(connector.code);
  const names = ['bad.pdf','note.docx','photo.gif','note.txt'];
  const result = await connector.dispatch(names.map(name => ({ ...packet, id: name, files: [{ id: 'doc', fileName: name, bytes: Buffer.from('broken') }] })), false);
  expect(result).toEqual({ issues: names.map(name => ({ dispute_id: name, code: 'UNSUPPORTED_ENCLOSURE_FORMAT', document_id: 'doc', filename: name })) });
});
