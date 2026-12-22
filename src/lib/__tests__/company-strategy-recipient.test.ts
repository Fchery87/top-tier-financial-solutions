import { describe, expect, it } from 'vitest';
import { deriveTargetRecipient } from '../dispute-policy-decision';
import { companyStrategyRefusal } from '../disputes/strategy-recipient';

describe('creditor and collector strategies', () => {
  it.each([
    ['goodwill', 'furnisher'], ['direct_dispute', 'furnisher'],
    ['debt_validation', 'collector'], ['pay_for_delete', 'collector'], ['cease_desist', 'collector'],
  ])('%s never defaults to a bureau', (methodology, recipient) => {
    expect(deriveTargetRecipient({ methodology })).toBe(recipient);
    expect(companyStrategyRefusal({ methodology, targetRecipient: 'bureau' })).toContain('credit bureau');
    expect(companyStrategyRefusal({ methodology, targetRecipient: recipient })).toBeNull();
  });

  it.each(['goodwill', 'direct_creditor'])('refuses a %s dispute type addressed to a bureau', (disputeType) => {
    expect(companyStrategyRefusal({ disputeType, targetRecipient: 'bureau' })).toContain('credit bureau');
  });

  it.each(['standard', 'method_of_verification'])('allows a %s dispute to a bureau', (disputeType) => {
    expect(companyStrategyRefusal({ disputeType, methodology: 'factual', targetRecipient: 'bureau' })).toBeNull();
  });
});
