import { describe, expect, it, vi } from 'vitest';
import { db } from '@/db/client';
import { decideHighRiskClaims, disputeItemRefs } from '@/lib/high-risk-claim-gate';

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

describe('personal-information item kind', () => {
  it('reads the legacy `personal` and the canonical `personal_info` as one kind', () => {
    expect(disputeItemRefs([{ id: 'a', kind: 'personal' }, { id: 'b', kind: 'personal_info' }, { id: 'c' }])).toEqual([
      { kind: 'personal_info', id: 'a' },
      { kind: 'personal_info', id: 'b' },
      { kind: 'tradeline', id: 'c' },
    ]);
  });

  it('matches the stored `personal` packet to a personal_info item', async () => {
    const packet = {
      id: 'packet-1', clientId: 'client-1', itemKind: 'personal', itemId: 'pi-1', claimType: 'never_late',
      documentIds: JSON.stringify(['doc-1']),
      confirmations: JSON.stringify([{ key: 'client_factual_claim_confirmed', confirmed: true }]),
    };
    (db as unknown as { select: unknown }).select = () => ({ from: () => ({ where: async () => [packet] }) });

    const decision = await decideHighRiskClaims({
      clientId: 'client-1', reasonCodes: ['never_late'], items: [{ kind: 'personal_info', id: 'pi-1' }],
    });

    expect(decision).toMatchObject({ kind: 'approved', evidencePacketIds: ['packet-1'] });
  });
});
