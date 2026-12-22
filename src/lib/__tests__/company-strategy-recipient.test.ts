import { describe, expect, it } from 'vitest';
import { deriveTargetRecipient } from '../dispute-policy-decision';
import { isBureauAddressedCompanyStrategy } from '../non-bureau-dispute';

describe('creditor and collector strategies', () => {
  it.each([
    ['goodwill', 'furnisher'], ['direct_dispute', 'furnisher'],
    ['debt_validation', 'collector'], ['pay_for_delete', 'collector'], ['cease_desist', 'collector'],
  ])('%s never defaults to a bureau', (methodology, recipient) => {
    expect(deriveTargetRecipient({ methodology })).toBe(recipient);
    expect(isBureauAddressedCompanyStrategy({ methodology }, 'bureau')).toBe(true);
    expect(isBureauAddressedCompanyStrategy({ methodology }, recipient)).toBe(false);
  });

  it.each(['goodwill', 'direct_creditor'])('refuses a %s dispute type addressed to a bureau', (disputeType) => {
    expect(isBureauAddressedCompanyStrategy({ disputeType }, 'bureau')).toBe(true);
  });

  it.each(['standard', 'method_of_verification'])('allows a %s dispute to a bureau', (disputeType) => {
    expect(isBureauAddressedCompanyStrategy({ disputeType, methodology: 'factual' }, 'bureau')).toBe(false);
  });
});
