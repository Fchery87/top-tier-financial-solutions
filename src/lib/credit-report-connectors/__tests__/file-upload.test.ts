import { describe, expect, it, vi } from 'vitest';
import { ConnectorInputError } from '@/lib/credit-report-connectors/types';
import { detectCreditReportSource } from '@/lib/parsers/detect-source';
import { fileUploadConnector } from '@/lib/credit-report-connectors/file-upload';

vi.mock('@/lib/parsers/detect-source', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/parsers/detect-source')>();
  return { ...actual, detectCreditReportSource: vi.fn(actual.detectCreditReportSource) };
});

const PDF_BYTES = '%PDF-1.7\n';
const make = (content: string | Uint8Array, name: string, type: string) => new File([content as BlobPart], name, { type });
const pdf = (type = 'application/pdf', name = 'report.pdf') => make(PDF_BYTES + 'x'.repeat(90), name, type);
const html = (type = 'text/html', name = 'r.html') => make('<html><body>Report</body></html>', name, type);
const ingest = (file: File, reportDate: string | null = null, bureau: string | null = null) =>
  fileUploadConnector.ingestUpload!({ file, bureau, reportDate });

describe('fileUploadConnector.ingestUpload', () => {
  it('maps the extension to the stored file type', async () => {
    await expect(ingest(pdf())).resolves.toMatchObject({ fileType: 'pdf', bureau: 'combined', reportDate: null, fileName: 'report.pdf', sourceProvider: null });
    await expect(ingest(html(), '2026-11-01', 'experian')).resolves.toMatchObject({ fileType: 'html', bureau: 'experian' });
    await expect(ingest(make('plain report text', 'r.txt', 'text/plain'))).resolves.toMatchObject({ fileType: 'txt' });
    await expect(ingest(html('text/html', 'r.HTM'))).resolves.toMatchObject({ fileType: 'html' });
  });

  it('accepts the empty and octet-stream types Windows browsers send', async () => {
    await expect(ingest(pdf('', 'a.pdf'))).resolves.toMatchObject({ fileType: 'pdf' });
    await expect(ingest(pdf('application/octet-stream', 'a.pdf'))).resolves.toMatchObject({ fileType: 'pdf' });
    await expect(ingest(html('', 'a.html'))).resolves.toMatchObject({ fileType: 'html' });
    await expect(ingest(make('text', 'a.txt', 'application/octet-stream'))).resolves.toMatchObject({ fileType: 'txt' });
  });

  it('detects the source provider for text formats', async () => {
    const report = new File(['<html>Your IdentityIQ Report</html>'], 'r.html', { type: 'text/html' });
    await expect(ingest(report)).resolves.toMatchObject({ sourceProvider: 'identityiq' });
  });

  it('refuses a declared type that contradicts the extension', async () => {
    await expect(ingest(pdf('image/png'))).rejects.toThrow(new ConnectorInputError('Invalid file type. Please upload PDF, HTML, or TXT.'));
    await expect(ingest(pdf('text/html'))).rejects.toThrow('Invalid file type');
    await expect(ingest(make('x', 'photo.png', 'image/png'))).rejects.toThrow('Invalid file type');
    await expect(ingest(make('x', 'noextension', ''))).rejects.toThrow('Invalid file type');
  });

  it('checks the file bytes against the type', async () => {
    await expect(ingest(make('not a pdf at all', 'x.pdf', 'application/pdf'))).rejects.toThrow('not a valid PDF');
    await expect(ingest(make('plain words, no markup', 'x.html', 'text/html'))).rejects.toThrow('not a valid HTML');
    await expect(ingest(make(new Uint8Array([72, 105, 0, 1, 2]), 'x.txt', 'text/plain'))).rejects.toThrow('not a valid text');
    await expect(ingest(make(new Uint8Array([60, 104, 0, 1]), 'x.html', 'text/html'))).rejects.toThrow('not a valid text');
  });

  it('rejects an oversize file and keeps the message', async () => {
    const big = { name: 'big.pdf', type: 'application/pdf', size: 10 * 1024 * 1024 + 1 } as unknown as File;
    await expect(ingest(big)).rejects.toThrow('File too large. Maximum size is 10MB.');
  });

  it('rejects an invalid report date instead of storing Invalid Date', async () => {
    await expect(ingest(pdf(), 'not-a-date')).rejects.toThrow(new ConnectorInputError('Invalid report date.'));
    await expect(ingest(pdf(), '2026-13-45')).rejects.toThrow('Invalid report date.');
    const result = await ingest(pdf(), '2026-11-01');
    expect(result.reportDate).toEqual(new Date('2026-11-01'));
  });

  it('declares upload but not pull', () => {
    expect(fileUploadConnector.capabilities).toEqual({ upload: true, pull: false });
    expect(fileUploadConnector.pull).toBeUndefined();
  });

  it('falls back to a null provider when detection throws', async () => {
    vi.mocked(detectCreditReportSource).mockImplementationOnce(() => { throw new Error('boom'); });
    await expect(ingest(html('text/html', 'r.html'))).resolves.toMatchObject({ fileType: 'html', sourceProvider: null });
  });
});

describe('fileUploadConnector.ingestUpload (review follow-ups)', () => {
  it('treats an inherited property name as an unsupported extension, not a crash', async () => {
    await expect(ingest(make('x', 'a.constructor', 'application/pdf'))).rejects.toThrow(new ConnectorInputError('Invalid file type. Please upload PDF, HTML, or TXT.'));
    await expect(ingest(make('x', 'a.__proto__', ''))).rejects.toThrow('Invalid file type');
    await expect(ingest(make('x', 'a.toString', ''))).rejects.toThrow('Invalid file type');
  });

  it('accepts a PDF marker that starts at the last offset the shared validator allows', async () => {
    const lead = 'x'.repeat(1020);
    await expect(ingest(make(lead + '%PDF-1.7 body', 'late.pdf', 'application/pdf'))).resolves.toMatchObject({ fileType: 'pdf' });
    await expect(ingest(make('x'.repeat(1100) + '%PDF-1.7', 'later.pdf', 'application/pdf'))).rejects.toThrow('not a valid PDF');
  });

  it('accepts an HTML report with long leading whitespace but still refuses content with no markup', async () => {
    await expect(ingest(make(' '.repeat(5000) + '<html><body>r</body></html>', 'ws.html', 'text/html'))).resolves.toMatchObject({ fileType: 'html' });
    await expect(ingest(make(' '.repeat(5000) + 'just words', 'ws2.html', 'text/html'))).rejects.toThrow('not a valid HTML');
  });

  it('refuses a report date that is not on the calendar and keeps valid and empty ones', async () => {
    await expect(ingest(pdf(), '2026-02-30')).rejects.toThrow('Invalid report date');
    await expect(ingest(pdf(), '2026-02-30T00:00:00Z')).rejects.toThrow('Invalid report date');
    await expect(ingest(pdf(), '02/30/2026')).rejects.toThrow('Invalid report date');
    await expect(ingest(pdf(), '2026-13-01')).rejects.toThrow('Invalid report date');
    await expect(ingest(pdf(), '2026-02-28')).resolves.toMatchObject({ reportDate: new Date('2026-02-28') });
    await expect(ingest(pdf(), '2028-02-29')).resolves.toMatchObject({ reportDate: new Date('2028-02-29') });
    await expect(ingest(pdf(), null)).resolves.toMatchObject({ reportDate: null });
  });
});
