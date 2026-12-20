import { describe, expect, it, vi } from 'vitest';
import { decideHighRiskClaims } from '@/lib/high-risk-claim-gate';

vi.mock('@/db/client', () => ({ db: {} }));

const base = { clientId: 'client-1', reasonCodes: ['verification_required'], items: [] };

describe('decideHighRiskClaims target recipient', () => {
  it.each([
    ['no hints (ADR 0004 default)', undefined, 'bureau'],
    ['a bureau dispute', { targetRecipient: 'bureau', disputeType: 'standard' }, 'bureau'],
    ['a debt validation letter', { disputeType: 'debt_validation' }, 'collector'],
    ['a direct-to-creditor strategy', { methodology: 'direct_creditor' }, 'furnisher'],
    ['an explicit CFPB complaint', { targetRecipient: 'cfpb', disputeType: 'fcra_violation_notice' }, 'cfpb'],
  ])('derives %s from the request, not a hardcoded bureau', async (_label, recipient, expected) => {
    const decision = await decideHighRiskClaims({ ...base, recipient });
    expect(decision.kind).toBe('approved');
    if (decision.kind === 'approved') expect(decision.policyDecision.targetRecipient).toBe(expected);
  });
});
