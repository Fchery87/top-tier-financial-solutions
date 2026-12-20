import { describe, expect, it } from 'vitest';
import { buildCreateDisputeRequestBody } from '../buildCreateDisputeRequestBody';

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

  it.each(['furnisher', 'collector'] as const)('sends the chosen %s recipient so the server derives the policy from it', (targetRecipient) => {
    expect(buildCreateDisputeRequestBody({ ...form, targetRecipient })).toMatchObject({ targetRecipient, reasonCodes: ['verification_required'] });
  });
});
