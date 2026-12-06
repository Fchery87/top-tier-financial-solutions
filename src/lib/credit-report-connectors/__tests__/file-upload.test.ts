import { describe, expect, it, vi } from 'vitest';
import { ConnectorInputError } from '@/lib/credit-report-connectors/types';
import { detectCreditReportSource } from '@/lib/parsers/detect-source';
import { fileUploadConnector } from '@/lib/credit-report-connectors/file-upload';

vi.mock('@/lib/parsers/detect-source', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/parsers/detect-source')>();
  return { ...actual, detectCreditReportSource: vi.fn(actual.detectCreditReportSource) };
});

const file = (type: string, size = 100, name = 'report.pdf') => new File([new Uint8Array(size)], name, { type });

describe('fileUploadConnector.ingestUpload', () => {
  it('maps the MIME type to the stored file type', async () => {
    await expect(fileUploadConnector.ingestUpload!({ file: file('application/pdf'), bureau: null, reportDate: null })).resolves.toMatchObject({ fileType: 'pdf', bureau: 'combined', reportDate: null, fileName: 'report.pdf', sourceProvider: null });
    await expect(fileUploadConnector.ingestUpload!({ file: file('text/html', 100, 'r.html'), bureau: 'experian', reportDate: '2026-11-01' })).resolves.toMatchObject({ fileType: 'html', bureau: 'experian' });
    await expect(fileUploadConnector.ingestUpload!({ file: file('text/plain', 100, 'r.txt'), bureau: null, reportDate: null })).resolves.toMatchObject({ fileType: 'txt' });
  });

  it('detects the source provider for text formats', async () => {
    const html = new File(['<html>Your IdentityIQ Report</html>'], 'r.html', { type: 'text/html' });
    await expect(fileUploadConnector.ingestUpload!({ file: html, bureau: null, reportDate: null })).resolves.toMatchObject({ sourceProvider: 'identityiq' });
  });

  it('keeps the existing error messages', async () => {
    await expect(fileUploadConnector.ingestUpload!({ file: file('image/png'), bureau: null, reportDate: null })).rejects.toThrow(new ConnectorInputError('Invalid file type. Please upload PDF, HTML, or TXT.'));
    await expect(fileUploadConnector.ingestUpload!({ file: file('application/pdf', 10 * 1024 * 1024 + 1), bureau: null, reportDate: null })).rejects.toThrow('File too large. Maximum size is 10MB.');
  });

  it('declares upload but not pull', () => {
    expect(fileUploadConnector.capabilities).toEqual({ upload: true, pull: false });
    expect(fileUploadConnector.pull).toBeUndefined();
  });

  it('falls back to a null provider when detection throws', async () => {
    vi.mocked(detectCreditReportSource).mockImplementationOnce(() => { throw new Error('boom'); });
    await expect(fileUploadConnector.ingestUpload!({ file: file('text/html', 10, 'r.html'), bureau: null, reportDate: null })).resolves.toMatchObject({ fileType: 'html', sourceProvider: null });
  });
});
