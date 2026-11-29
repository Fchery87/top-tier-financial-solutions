import { describe, expect, it } from 'vitest';
import { attachmentDisposition } from '@/lib/r2-storage';

describe('attachmentDisposition', () => {
  it('produces an attachment header with a safe ASCII name and an encoded UTF-8 name', () => {
    const header = attachmentDisposition('My "ID"\r\névil.pdf');
    expect(header.startsWith('attachment; filename="')).toBe(true);
    expect(header).not.toMatch(/[\r\n]/);
    expect(header).not.toContain('"ID"');
    expect(header).toContain("filename*=UTF-8''My%20%22ID%22%0D%0A%C3%A9vil.pdf");
  });
});
