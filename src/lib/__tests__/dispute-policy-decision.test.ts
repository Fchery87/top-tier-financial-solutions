import { describe, expect, it } from 'vitest';
import { decideDisputePolicy, deriveTargetRecipient, evaluateDisputePolicy, roundLetters } from '@/lib/dispute-policy-decision';

describe('evaluateDisputePolicy', () => {
  it('approves an ordinary verification dispute without AI policy decisions', () => {
    const decision = evaluateDisputePolicy({
      claimType: 'verification_required',
      bureau: 'experian',
      itemType: 'collection',
      hasEvidencePacket: true,
      hasClientFactualConfirmation: false,
    });

    expect(decision).toEqual({
      approved: true,
      reasonCodes: ['verification_required'],
      requiredEvidence: ['identity_document', 'proof_of_address'],
      claimRisk: 'ordinary',
      targetRecipient: 'bureau',
      violations: [],
    });
  });

  it('blocks a high-risk factual claim until evidence and explicit client confirmation exist', () => {
    const decision = evaluateDisputePolicy({
      claimType: 'identity_theft',
      bureau: 'equifax',
      itemType: 'inquiry',
      hasEvidencePacket: false,
      hasClientFactualConfirmation: false,
    });

    expect(decision).toEqual({
      approved: false,
      reasonCodes: ['identity_theft'],
      requiredEvidence: ['identity_document', 'proof_of_address', 'claim_specific_evidence'],
      claimRisk: 'high',
      targetRecipient: 'bureau',
      violations: [
        'High-risk claims require claim-specific evidence.',
        'High-risk claims require explicit client factual confirmation.',
      ],
    });
  });

  it('approves a high-risk factual claim when evidence and explicit client confirmation exist', () => {
    const decision = evaluateDisputePolicy({
      claimType: 'identity_theft',
      bureau: 'equifax',
      itemType: 'inquiry',
      hasEvidencePacket: true,
      hasClientFactualConfirmation: true,
    });

    expect(decision).toEqual({
      approved: true,
      reasonCodes: ['identity_theft'],
      requiredEvidence: ['identity_document', 'proof_of_address', 'claim_specific_evidence'],
      claimRisk: 'high',
      targetRecipient: 'bureau',
      violations: [],
    });
  });
});

describe('decideDisputePolicy', () => {
  it('approves ordinary claims and unions their reason codes and evidence', () => {
    expect(decideDisputePolicy({
      reasonCodes: ['verification_required', 'inaccurate_reporting', 'verification_required'],
      hasEvidencePacket: false,
      hasClientFactualConfirmation: false,
    })).toEqual({
      approved: true,
      reasonCodes: ['verification_required', 'inaccurate_reporting'],
      requiredEvidence: ['identity_document', 'proof_of_address'],
      claimRisk: 'ordinary',
      targetRecipient: 'bureau',
      violations: [],
    });
  });

  it('is high risk and refused when any claim is high risk without evidence and confirmation', () => {
    expect(decideDisputePolicy({
      reasonCodes: ['verification_required', 'not_mine'],
      hasEvidencePacket: false,
      hasClientFactualConfirmation: false,
    })).toEqual({
      approved: false,
      reasonCodes: ['verification_required', 'not_mine'],
      requiredEvidence: ['identity_document', 'proof_of_address', 'claim_specific_evidence'],
      claimRisk: 'high',
      targetRecipient: 'bureau',
      violations: [
        'High-risk claims require claim-specific evidence.',
        'High-risk claims require explicit client factual confirmation.',
      ],
    });
  });

  it('approves a high-risk claim with evidence and client confirmation', () => {
    const decision = decideDisputePolicy({ reasonCodes: ['identity_theft'], hasEvidencePacket: true, hasClientFactualConfirmation: true });
    expect(decision).toMatchObject({ approved: true, claimRisk: 'high', violations: [] });
  });

  it('refuses a request with no reason codes', () => {
    expect(decideDisputePolicy({ reasonCodes: [], hasEvidencePacket: true, hasClientFactualConfirmation: true })).toMatchObject({
      approved: false,
      violations: ['At least one dispute reason code is required.'],
    });
  });
});

describe('deriveTargetRecipient (ADR 0004: the default stays bureau)', () => {
  it.each([
    [{}, 'bureau'],
    [{ disputeType: 'standard', methodology: 'factual' }, 'bureau'],
    [{ disputeType: 'method_of_verification', methodology: 'method_of_verification' }, 'bureau'],
    [{ methodology: 'consumer_law' }, 'bureau'],
    [{ disputeType: 'fcra_violation_notice' }, 'bureau'],
    [{ targetRecipient: 'bureau' }, 'bureau'],
    [{ targetRecipient: 'cfpb' }, 'cfpb'],
    [{ targetRecipient: 'collector' }, 'collector'],
    [{ targetRecipient: 'creditor' }, 'furnisher'],
    [{ targetRecipient: 'furnisher' }, 'furnisher'],
    [{ escalationPath: 'cfpb' }, 'cfpb'],
    [{ disputeType: 'direct_creditor' }, 'furnisher'],
    [{ disputeType: 'goodwill' }, 'furnisher'],
    [{ methodology: 'goodwill' }, 'furnisher'],
    [{ disputeType: 'debt_validation' }, 'collector'],
    [{ methodology: 'debt_validation' }, 'collector'],
    [{ targetRecipient: 'bureau', disputeType: 'debt_validation' }, 'bureau'],
    [{ targetRecipient: 'something-else' }, 'bureau'],
    [{ targetRecipient: 'constructor', disputeType: 'toString' }, 'bureau'],
  ] as const)('%j -> %s', (input, expected) => {
    expect(deriveTargetRecipient(input)).toBe(expected);
  });

  it('puts the derived recipient on the policy decision and leaves the default alone', () => {
    const base = { reasonCodes: ['verification_required'], hasEvidencePacket: false, hasClientFactualConfirmation: false };
    expect(decideDisputePolicy(base).targetRecipient).toBe('bureau');
    expect(decideDisputePolicy({ ...base, recipient: { targetRecipient: 'cfpb' } }).targetRecipient).toBe('cfpb');
    expect(decideDisputePolicy({ ...base, recipient: { disputeType: 'debt_validation' } }).targetRecipient).toBe('collector');
    expect(decideDisputePolicy({ ...base, recipient: { methodology: 'goodwill' } }).targetRecipient).toBe('furnisher');
  });
});

describe('roundLetters', () => {
  it('returns only bureau letters when mixed with company letters and CFPB complaints', () => {
    const bureau = { round: 2, escalationPath: 'bureau' };
    const unreadable = { round: 1, policyDecision: '{not-json' };
    const cfpbPath = { round: 3, escalationPath: 'cfpb' };
    const cfpbDecision = { round: 4, escalationPath: null, policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }) };
    const collector = { round: 5, escalationPath: 'collector' };
    expect(roundLetters([bureau, unreadable, cfpbPath, cfpbDecision, collector])).toEqual([bureau, unreadable]);
  });

  it('falls back to all rows for CFPB-only and company-only histories', () => {
    const cfpbOnly = [
      { round: 1, escalationPath: 'cfpb' },
      { round: 2, policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }) },
    ];
    expect(roundLetters(cfpbOnly)).toEqual(cfpbOnly);

    const companyOnly = [
      { round: 1, escalationPath: 'collector' },
      { round: 2, methodology: 'goodwill' },
    ];
    expect(roundLetters(companyOnly)).toEqual(companyOnly);
  });
});
