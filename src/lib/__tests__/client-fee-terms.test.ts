import { describe, expect, it } from 'vitest';
import { describeTermsForAgreement } from '@/lib/client-fee-terms-store';

describe('describeTermsForAgreement', () => {
  it('produces the snapshot text and the html table', () => {
    const result = describeTermsForAgreement({ deletion: { collection: 15000, other: 10000 } });
    expect(result.text).toBe('Pay-per-deletion fees, charged only after each deletion is verified:\nCollection deletion, per bureau: $150.00\nAny other item deletion, per bureau: $100.00');
    expect(result.html).toContain('<table');
  });

  it('uses the credit audit heading when only the fallback and an audit price exist', () => {
    const result = describeTermsForAgreement({ deletion: { other: 10000 }, credit_audit: 9900 });
    expect(result.text.split('\n')[0]).toBe('Credit audit fee, charged after the audit report is delivered:');
    expect(result.text).toContain('Credit audit: $99.00');
    expect(result.text).not.toContain('Any other item');
    expect(result.html).not.toContain('Any other item');
  });
});
