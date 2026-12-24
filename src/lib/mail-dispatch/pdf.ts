import { PDFDocument, StandardFonts, degrees, rgb, type PDFFont } from 'pdf-lib';
import { embedPacketFont, winAnsiSafe } from '@/lib/pdf-text';
import type { Enclosure, Issue, Packet } from './index';

const letterSize: [number, number] = [612, 792];

function renderLetter(pdf: PDFDocument, font: PDFFont, rawPacket: Packet) {
  // Only a character the font lacks is replaced, and on the page only; the packet keeps the original.
  const packet = {
    ...rawPacket,
    sender: winAnsiSafe(font, rawPacket.sender),
    recipient: winAnsiSafe(font, rawPacket.recipient),
    letter: winAnsiSafe(font, rawPacket.letter),
  };
  let page = pdf.addPage(letterSize);
  // Baselines measured from top of the sheet; keep descenders inside each window.
  function address(text: string, top: number, width: number) {
    const lines = text.split('\n');
    const size = Math.min(11, ...lines.map(line => width / font.widthOfTextAtSize(line, 1)));
    if (size < 8 || lines.length > 4) throw Error('Address outside window');
    page.drawText(text, { x: 50, y: 792 - top, size, lineHeight: 14, font });
  }
  address(packet.sender, 53, 215);
  address(packet.recipient, 164, 250);
  let y = 535;
  function print(line: string) {
    if (y < 54) {
      page = pdf.addPage(letterSize);
      y = 732;
    }
    page.drawText(line, { x: 54, y, font, size: 11 });
    y -= 15;
  }
  // Measuring a whole line again for every character is slow with an embedded font.
  const widths = new Map<string, number>();
  const widthOf = (char: string) => {
    let width = widths.get(char);
    if (width === undefined) widths.set(char, width = font.widthOfTextAtSize(char, 11));
    return width;
  };
  for (const paragraph of packet.letter.replace(/\r\n?/g, '\n').replaceAll('\t', '    ').split('\n')) {
    let line = '';
    let lineWidth = 0;
    for (const char of paragraph) {
      if (lineWidth + widthOf(char) > 504) {
        const split = line.lastIndexOf(' ') + 1 || line.length;
        print(line.slice(0, split));
        line = line.slice(split);
        lineWidth = [...line].reduce((sum, kept) => sum + widthOf(kept), 0);
      }
      line += char;
      lineWidth += widthOf(char);
    }
    print(line);
  }
}

export async function appendPdfEnclosure(pdf: PDFDocument, file: Enclosure) {
  const { bytes, fileName } = file;
  if (/\.pdf$/i.test(fileName)) {
    if (!Buffer.from(bytes.subarray(-1024)).includes('%%EOF')) throw Error('Truncated PDF');
    const source = await PDFDocument.load(bytes, { throwOnInvalidObject: true });
    if (!source.getPageCount() || source.getPageCount() > 100) throw Error('Invalid page count');
    // Embed only printable content. Do not copy document actions or interactive annotations.
    if (source.getForm().getFields().length) source.getForm().flatten();
    for (const original of source.getPages()) {
      const page = pdf.addPage(letterSize);
      if (!original.node.Contents()) continue;
      const { x, y, width, height } = original.getCropBox();
      if (!(width > 0 && height > 0)) throw Error('Invalid page');
      const embedded = await pdf.embedPage(original, { left: x, bottom: y, right: x + width, top: y + height });
      await embedded.embed();
      const angle = (original.getRotation().angle % 360 + 360) % 360;
      const sideways = angle === 90 || angle === 270;
      const scale = Math.min(612 / (sideways ? height : width), 792 / (sideways ? width : height));
      const w = width * scale, h = height * scale;
      const offsets = new Map([[0, [-w,-h]], [90, [-h,w]], [180, [w,h]], [270, [h,-w]]]);
      const offset = offsets.get(angle);
      if (!offset) throw Error('Invalid rotation');
      page.drawPage(embedded, { x: 306 + offset[0]/2, y: 396 + offset[1]/2, width: w, height: h, rotate: degrees(-angle) });
    }
    return;
  }
  const png = /\.png$/i.test(fileName);
  if (png) {
    const header = Buffer.from(bytes.subarray(0,24));
    if (header.readUInt32BE(16) * header.readUInt32BE(20) > 25000000) throw Error('Oversized PNG');
  } else if (!/\.jpe?g$/i.test(fileName)) throw Error('Unsupported file');
  const image = png ? await pdf.embedPng(bytes) : await pdf.embedJpg(Uint8Array.from(bytes));
  const size = image.scaleToFit(540, 720);
  pdf.addPage(letterSize).drawImage(image, { ...size, x: (612-size.width)/2, y: (792-size.height)/2 });
}

export async function renderPackets(packets: Packet[], draft: boolean) {
  const pdf = await PDFDocument.create();
  const font = await embedPacketFont(pdf);
  const issues: Issue[] = [];
  for (const packet of packets) {
    try { renderLetter(pdf, font, packet); }
    catch { issues.push({ dispute_id: packet.id, code: 'LETTER_NOT_PRINTABLE' }); }
    for (const file of packet.files) {
      try { await appendPdfEnclosure(pdf, file); }
      catch {
        issues.push({ dispute_id: packet.id, code: 'UNSUPPORTED_ENCLOSURE_FORMAT', document_id: file.id, filename: file.fileName });
      }
    }
  }
  if (issues.length) return { issues };
  const stamp = draft ? await pdf.embedFont(StandardFonts.Helvetica) : null;
  if (stamp) for (const page of pdf.getPages()) {
    page.drawText('DRAFT - DO NOT MAIL', { x: 65, y: 235, size: 45, font: stamp, rotate: degrees(32), color: rgb(0.8,0,0), opacity: 0.42 });
  }
  return { bytes: await pdf.save() };
}
