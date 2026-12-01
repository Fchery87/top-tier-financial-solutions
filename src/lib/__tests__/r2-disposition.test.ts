import { describe, expect, it, vi } from 'vitest';

const getSignedUrlMock = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: getSignedUrlMock }));

import { attachmentDisposition, getSignedDownloadUrl } from '@/lib/r2-storage';

describe('attachmentDisposition', () => {
  it('produces an attachment header with a safe ASCII name and an encoded UTF-8 name', () => {
    const header = attachmentDisposition('My "ID"\r\névil.pdf');
    expect(header.startsWith('attachment; filename="')).toBe(true);
    expect(header).not.toMatch(/[\r\n]/);
    expect(header).not.toContain('"ID"');
    expect(header).toContain("filename*=UTF-8''My%20%22ID%22%0D%0A%C3%A9vil.pdf");
  });
});

describe('getSignedDownloadUrl', () => {
  it('overrides the response content type and disposition when asked', async () => {
    getSignedUrlMock.mockResolvedValue('https://signed.example/x');
    await getSignedDownloadUrl('client-documents/c1/other/page.html', 60, { downloadFileName: 'page.html', contentType: 'application/octet-stream' });
    const command = getSignedUrlMock.mock.calls[0][1] as { input: Record<string, unknown> };
    expect(command.input).toMatchObject({
      Key: 'client-documents/c1/other/page.html',
      ResponseContentType: 'application/octet-stream',
      ResponseContentDisposition: expect.stringMatching(/^attachment; filename="page.html"/),
    });
    expect(getSignedUrlMock.mock.calls[0][2]).toEqual({ expiresIn: 60 });
  });

  it('leaves the stored headers alone when given no options', async () => {
    getSignedUrlMock.mockResolvedValue('https://signed.example/y');
    await getSignedDownloadUrl('k', 60);
    const command = getSignedUrlMock.mock.calls.at(-1)![1] as { input: Record<string, unknown> };
    expect(command.input).not.toHaveProperty('ResponseContentType');
    expect(command.input).not.toHaveProperty('ResponseContentDisposition');
  });
});
