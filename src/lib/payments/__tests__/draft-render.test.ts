import { describe, expect, it } from 'vitest';
import { renderDraftHtml } from '@/lib/payments/draft-render';

const data = {
  payeeName: 'Top Tier Financial Solutions', signerName: 'Pat <b>Client</b>', routingNumber: '021000021',
  accountNumber: '123456789', amountCents: 12345, invoiceNumber: 'INV-2703-AAAA', attemptId: 'att-12345678',
  printedBy: 'admin@example.com', printedAt: new Date('2027-03-20T12:00:00.000Z'),
};

describe('renderDraftHtml', () => {
  const html = renderDraftHtml(data);
  it('carries the legal legend, the amount in numbers and words, and the invoice memo', () => {
    expect(html).toContain('Authorized by your depositor');
    expect(html).toContain('$123.45');
    expect(html).toContain('One hundred twenty-three and 45/100 dollars');
    expect(html).toContain('INV-2703-AAAA');
  });
  it('prints the MICR line with routing and account numbers', () => {
    expect(html).toContain('021000021');
    expect(html).toContain('123456789');
  });
  it('escapes untrusted text and is watermarked with who printed it', () => {
    expect(html).not.toContain('<b>Client</b>');
    expect(html).toContain('Pat &lt;b&gt;Client&lt;/b&gt;');
    expect(html).toContain('admin@example.com');
  });
  it('is not indexable', () => {
    expect(html).toContain('noindex');
  });
});
