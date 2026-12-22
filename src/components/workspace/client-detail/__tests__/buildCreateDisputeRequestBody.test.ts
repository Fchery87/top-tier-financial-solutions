import { describe, expect, it } from 'vitest';
import { buildCreateDisputeRequestBody, CREATE_DISPUTE_TYPE_OPTIONS } from '../buildCreateDisputeRequestBody';

const form = {
  clientId: 'client-1',
  negativeItemId: 'item-1',
  bureau: 'experian',
  disputeReason: 'This collection is inaccurate.',
  disputeType: 'standard',
  reasonCode: 'verification_required',
};

describe('buildCreateDisputeRequestBody', () => {
  it('sends the bureau as the recipient unless staff chose another (ADR 0004 default)', () => {
    expect(buildCreateDisputeRequestBody(form).targetRecipient).toBe('bureau');
  });

  it.each(['furnisher', 'collector'] as const)('sends a courtesy request to the chosen %s with its strategy', (targetRecipient) => {
    expect(buildCreateDisputeRequestBody({ ...form, disputeType: 'direct_creditor', targetRecipient }))
      .toMatchObject({ targetRecipient, methodology: 'direct_dispute', reasonCodes: ['verification_required'] });
  });

  it('never addresses a goodwill letter to a bureau or a collector', () => {
    for (const targetRecipient of [undefined, 'bureau', 'collector', 'furnisher'] as const) {
      expect(buildCreateDisputeRequestBody({ ...form, disputeType: 'goodwill', targetRecipient }))
        .toMatchObject({ targetRecipient: 'furnisher', methodology: 'goodwill' });
    }
  });

  it('does not offer Method of Verification, which needs the prior dispute', () => {
    expect(CREATE_DISPUTE_TYPE_OPTIONS.map(option => option.value)).toEqual(['standard', 'direct_creditor', 'goodwill']);
  });

  it.each(['standard', 'method_of_verification'])('keeps a %s dispute with the bureau and sends no strategy', (disputeType) => {
    const body = buildCreateDisputeRequestBody({ ...form, disputeType, targetRecipient: 'furnisher' });
    expect(body.targetRecipient).toBe('bureau');
    expect(body).not.toHaveProperty('methodology');
  });
});
