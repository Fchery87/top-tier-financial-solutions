import { describe, expect, it } from 'vitest';
import { agreementDocumentStatus, disputesForEngagement, latestRoundFacts, selectPrimaryEngagement, requiredDocumentStatus, stageSteps, staleRoundNeedsManualReimport, STALE_ROUND_NOTE, type StageStepFacts } from '@/lib/client-workspace/stage-steps';

const facts = (over: Partial<StageStepFacts>): StageStepFacts => ({
  stage: null,
  firstDisputePackageSubmitted: false,
  reportsImported: 0,
  roundsSent: 0,
  latestRoundAllResponded: false,
  reportAfterLatestRound: false,
  ...over,
});

describe('stageSteps', () => {
  it('lists onboarding steps from data', () => {
    expect(stageSteps(facts({ stage: 'ready_for_first_work', reportsImported: 1 }))).toEqual([
      { key: 'report_imported', label: 'Credit report imported', done: true },
      { key: 'first_package', label: 'First dispute package submitted', done: false },
    ]);
  });

  it('marks onboarding steps open when nothing is imported and done when the package went out', () => {
    expect(stageSteps(facts({ stage: 'onboarding_documents_required', firstDisputePackageSubmitted: true }))).toEqual([
      { key: 'report_imported', label: 'Credit report imported', done: false },
      { key: 'first_package', label: 'First dispute package submitted', done: true },
    ]);
  });

  it('lists round steps while active', () => {
    expect(stageSteps(facts({
      stage: 'awaiting_response', firstDisputePackageSubmitted: true, reportsImported: 2, roundsSent: 2, latestRoundAllResponded: true,
    }))).toEqual([
      { key: 'round_sent', label: 'Round 2 letters sent', done: true },
      { key: 'responses_in', label: 'All round 2 responses recorded', done: true },
      { key: 'report_after_round', label: 'New credit report after round 2', done: false },
    ]);
  });

  it('shows round 1 as not yet sent when no round went out', () => {
    expect(stageSteps(facts({ stage: 'active_dispute_cycle' }))).toEqual([
      { key: 'round_sent', label: 'Round 1 letters sent', done: false },
      { key: 'responses_in', label: 'All round 1 responses recorded', done: false },
      { key: 'report_after_round', label: 'New credit report after round 1', done: false },
    ]);
  });

  it.each(['lead', 'consultation_scheduled', 'qualified', 'agreement_sent', 'agreement_signed', 'cancellation_window', 'maintenance_monitoring', 'closed'] as const)(
    'has no internal steps for %s',
    (stage) => {
      expect(stageSteps(facts({ stage }))).toEqual([]);
    },
  );

  it('returns no steps without an engagement', () => {
    expect(stageSteps(facts({}))).toEqual([]);
  });
});

describe('requiredDocumentStatus', () => {
  const doc = (documentType: string, reviewStatus: string, day: number, id?: string) => ({ id, documentType, reviewStatus, createdAt: new Date(2026, 11, day) });
  const open = (documentType: string | null, kind = 'upload_document') => ({ kind, documentType });

  it('uses the newest document of the type', () => {
    expect(requiredDocumentStatus('proof_of_address', [doc('proof_of_address', 'rejected', 1), doc('proof_of_address', 'pending_review', 3)], [])).toBe('pending_review');
  });
  it('is rejected when the newest document was rejected', () => {
    expect(requiredDocumentStatus('government_id', [doc('government_id', 'accepted', 1), doc('government_id', 'rejected', 3)], [])).toBe('rejected');
  });
  it('is accepted when the newest document was accepted, even after an older rejection', () => {
    expect(requiredDocumentStatus('government_id', [doc('government_id', 'rejected', 1), doc('government_id', 'accepted', 3)], [])).toBe('accepted');
  });
  it('is pending_review when the newest document waits, even with an older accepted one', () => {
    expect(requiredDocumentStatus('government_id', [doc('government_id', 'accepted', 1), doc('government_id', 'pending_review', 3)], [])).toBe('pending_review');
  });
  it('is requested when only an open request exists', () => {
    expect(requiredDocumentStatus('government_id', [], [open('government_id')])).toBe('requested');
  });
  it('is requested when the only document type on file is a different one', () => {
    expect(requiredDocumentStatus('government_id', [doc('ssn_card', 'accepted', 1)], [open('government_id')])).toBe('requested');
  });
  it('ignores open requests for other types and other kinds', () => {
    expect(requiredDocumentStatus('government_id', [], [open('proof_of_address'), open('government_id', 'upload_credit_report'), open(null)])).toBe('missing');
  });
  it('is missing otherwise', () => {
    expect(requiredDocumentStatus('government_id', [doc('ssn_card', 'accepted', 1)], [])).toBe('missing');
  });
  it('a rejected document with a waiting request for the type shows as requested', () => {
    expect(requiredDocumentStatus('government_id', [doc('government_id', 'rejected', 1)], [open('government_id')])).toBe('requested');
    expect(requiredDocumentStatus('government_id', [doc('government_id', 'rejected', 1)], [open('proof_of_address')])).toBe('rejected');
  });
  it('a pending or accepted document wins over an open request', () => {
    expect(requiredDocumentStatus('government_id', [doc('government_id', 'pending_review', 1)], [open('government_id')])).toBe('pending_review');
    expect(requiredDocumentStatus('government_id', [doc('government_id', 'accepted', 1)], [open('government_id')])).toBe('accepted');
  });
  it('breaks equal timestamps on the larger id, whatever the input order', () => {
    const a = doc('government_id', 'rejected', 5, 'a');
    const b = doc('government_id', 'accepted', 5, 'b');
    expect(requiredDocumentStatus('government_id', [a, b], [])).toBe('accepted');
    expect(requiredDocumentStatus('government_id', [b, a], [])).toBe('accepted');
    const c = doc('government_id', 'pending_review', 5, 'c');
    expect(requiredDocumentStatus('government_id', [c, b, a], [])).toBe('pending_review');
  });
  it('treats an unknown review status as missing', () => {
    expect(requiredDocumentStatus('government_id', [doc('government_id', 'weird', 1)], [])).toBe('missing');
  });
});

describe('agreementDocumentStatus', () => {
  it('is accepted once any agreement is signed', () => {
    expect(agreementDocumentStatus(['cancelled', 'signed'])).toBe('accepted');
  });
  it('is requested while an agreement is out for signature', () => {
    expect(agreementDocumentStatus(['draft', 'pending'])).toBe('requested');
  });
  it('is missing when none was sent', () => {
    expect(agreementDocumentStatus([])).toBe('missing');
    expect(agreementDocumentStatus(['draft', 'expired', 'cancelled'])).toBe('missing');
  });
});

describe('latestRoundFacts', () => {
  const d = (round: number | null, sentDay: number | null, responded: boolean, status: string | null = 'sent') => ({
    round, status, sentAt: sentDay ? new Date(2026, 10, sentDay) : null, responseReceivedAt: responded ? new Date(2026, 11, 1) : null,
  });

  it('is empty when nothing was sent', () => {
    expect(latestRoundFacts([])).toEqual({ roundsSent: 0, latestRoundAllResponded: false, latestRoundFirstSentAt: null });
    expect(latestRoundFacts([d(1, null, false), d(1, 3, false, 'draft'), d(1, 3, false, 'withdrawn')])).toEqual({ roundsSent: 0, latestRoundAllResponded: false, latestRoundFirstSentAt: null });
  });

  it('describes the highest sent round, with its earliest send date', () => {
    const result = latestRoundFacts([d(1, 1, true), d(2, 9, true), d(2, 5, false)]);
    expect(result).toEqual({ roundsSent: 2, latestRoundAllResponded: false, latestRoundFirstSentAt: new Date(2026, 10, 5) });
  });

  it('is all responded when every dispute in the latest round has a response', () => {
    expect(latestRoundFacts([d(1, 1, false), d(2, 5, true), d(2, 6, true)]).latestRoundAllResponded).toBe(true);
  });

  it('treats a missing round as round 1', () => {
    expect(latestRoundFacts([d(null, 2, true)]).roundsSent).toBe(1);
  });
});

describe('selectPrimaryEngagement', () => {
  const e = (id: string, serviceType: string, day: number) => ({ id, serviceType, openedAt: new Date(2026, 10, day) });
  it('is null without engagements', () => {
    expect(selectPrimaryEngagement([])).toBeNull();
  });
  it('prefers credit restoration over credit audit, whatever the dates', () => {
    expect(selectPrimaryEngagement([e('a', 'credit_restoration', 1), e('b', 'credit_audit', 9)])?.id).toBe('a');
    expect(selectPrimaryEngagement([e('b', 'credit_audit', 9), e('a', 'credit_restoration', 1)])?.id).toBe('a');
  });
  it('then takes the newest, then the larger id', () => {
    expect(selectPrimaryEngagement([e('a', 'credit_audit', 1), e('b', 'credit_audit', 5)])?.id).toBe('b');
    expect(selectPrimaryEngagement([e('a', 'credit_audit', 5), e('b', 'credit_audit', 5)])?.id).toBe('b');
    expect(selectPrimaryEngagement([e('b', 'credit_audit', 5), e('a', 'credit_audit', 5)])?.id).toBe('b');
  });
});

describe('disputesForEngagement', () => {
  const row = (serviceEngagementId: string | null) => ({ serviceEngagementId });
  const rows = [row('r1'), row('a1'), row(null)];
  it('keeps the engagement own disputes', () => {
    expect(disputesForEngagement(rows, { id: 'a1', serviceType: 'credit_audit' }, 1)).toEqual([row('a1')]);
  });
  it('adds legacy unlinked disputes only for the single active restoration engagement', () => {
    expect(disputesForEngagement(rows, { id: 'r1', serviceType: 'credit_restoration' }, 1)).toEqual([row('r1'), row(null)]);
    expect(disputesForEngagement(rows, { id: 'r1', serviceType: 'credit_restoration' }, 2)).toEqual([row('r1')]);
  });
});

describe('staleRoundNeedsManualReimport', () => {
  const now = new Date('2026-12-01T00:00:00Z');
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86400_000);
  const base = { serviceType: 'credit_restoration', latestRoundFirstSentAt: daysAgo(121), reportAfterLatestRound: false, hasOpenReimportRequest: false, now };

  it('flags a round first sent more than 120 days ago with no report and no open request', () => {
    expect(staleRoundNeedsManualReimport(base)).toBe(true);
    expect(STALE_ROUND_NOTE).toBe('Latest round was sent more than 120 days ago; no automatic re-import request will be opened. Ask the client for a new credit report manually.');
  });

  it('does not flag exactly 120 days, a recent round or no sent round', () => {
    expect(staleRoundNeedsManualReimport({ ...base, latestRoundFirstSentAt: daysAgo(120) })).toBe(false);
    expect(staleRoundNeedsManualReimport({ ...base, latestRoundFirstSentAt: daysAgo(40) })).toBe(false);
    expect(staleRoundNeedsManualReimport({ ...base, latestRoundFirstSentAt: null })).toBe(false);
  });

  it('does not flag when a report was imported since, a request is open, or it is not a restoration engagement', () => {
    expect(staleRoundNeedsManualReimport({ ...base, reportAfterLatestRound: true })).toBe(false);
    expect(staleRoundNeedsManualReimport({ ...base, hasOpenReimportRequest: true })).toBe(false);
    expect(staleRoundNeedsManualReimport({ ...base, serviceType: 'credit_audit' })).toBe(false);
  });
});

describe('latestRoundFacts and company letters', () => {
  const sent = (round: number, escalationPath: string | null, day: string, policyDecision?: string | null) => ({
    round, escalationPath, policyDecision, status: 'sent', sentAt: new Date(`2026-10-${day}T00:00:00Z`), responseReceivedAt: null,
  });

  it('takes the round from the bureau letters when a company letter has a higher number', () => {
    expect(latestRoundFacts([sent(1, 'bureau', '01'), sent(3, 'collector', '20')]))
      .toMatchObject({ roundsSent: 1, latestRoundFirstSentAt: new Date('2026-10-01T00:00:00Z') });
  });

  it('ignores CFPB complaints when bureau letters exist', () => {
    expect(latestRoundFacts([
      sent(2, 'bureau', '01'),
      sent(3, 'cfpb', '15'),
      sent(4, null, '20', JSON.stringify({ targetRecipient: 'cfpb' })),
    ])).toMatchObject({ roundsSent: 2, latestRoundFirstSentAt: new Date('2026-10-01T00:00:00Z') });
  });

  it('still follows company letters or CFPB complaints when no bureau letter was sent', () => {
    expect(latestRoundFacts([sent(2, 'creditor', '05')])).toMatchObject({ roundsSent: 2 });
    expect(latestRoundFacts([sent(3, 'cfpb', '10')])).toMatchObject({ roundsSent: 3 });
  });
});
