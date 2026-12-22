import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { calculateDisputeDeadlines } from '@/lib/dispute-automation';
import { isCompanyDispute } from '@/lib/dispute-policy-decision';
import { decideAddToRound } from '@/lib/next-round';
import { getResponseReviewRecommendation } from '@/lib/response-review-recommendation';
import { manualFollowUpFrom } from '@/lib/escalation-follow-up';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), transaction: vi.fn() }));
const generate = vi.hoisted(() => vi.fn());
vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/settings-service', () => ({ upsertJsonSetting: vi.fn() }));
vi.mock('@/lib/ai-letter-generator', () => ({ generateUniqueDisputeLetter: generate }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'admin-1' })) }));

const collectorLetter = {
  id: 'd-1', clientId: 'client-1', negativeItemId: 'item-1', itemKind: 'tradeline', bureau: 'transunion', round: 1,
  status: 'sent', escalationPath: 'collector', disputeType: 'standard', methodology: 'debt_validation',
  responseReceivedAt: null, responseDocumentUrl: null, outcome: null,
  responseDeadline: new Date('2026-08-01T00:00:00.000Z'), escalationReadyAt: new Date('2026-08-15T00:00:00.000Z'),
};

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.select.mockReset();
});

describe('the recipient of a stored dispute', () => {
  it.each([
    [{ escalationPath: 'collector' }, true],
    [{ escalationPath: 'furnisher' }, true],
    [{ escalationPath: null, methodology: 'goodwill' }, true],
    [{ escalationPath: null, disputeType: 'direct_creditor' }, true],
    [{ escalationPath: 'bureau', methodology: 'debt_validation' }, false],
    [{ escalationPath: 'cfpb' }, false],
    [{ escalationPath: null, disputeType: 'method_of_verification' }, false],
  ])('%o is a company letter: %s', (stored, company) => {
    expect(isCompanyDispute(stored)).toBe(company);
  });
});

describe('automatic escalation', () => {
  it.each([
    ['an unanswered collector letter', collectorLetter],
    ['an unanswered goodwill letter with no stored path', { ...collectorLetter, escalationPath: null, methodology: 'goodwill' }],
  ])('drafts nothing for %s and lists it for staff', async (_name, candidate) => {
    dbMock.select
      .mockReturnValueOnce(queryChain([candidate]))
      .mockReturnValueOnce(queryChain([]));
    const { runDisputeEscalationAutomation } = await import('@/lib/dispute-escalation-runner');

    const result = await runDisputeEscalationAutomation({ dryRun: false });

    expect(result).toMatchObject({ checked: 1, escalated: 0, skipped: 1, skip_reasons: [{ dispute_id: 'd-1', reason: 'company_letter' }] });
    expect(generate).not.toHaveBeenCalled();
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(manualFollowUpFrom({ dryRun: false, skipReasons: result.skip_reasons }).items).toEqual([{ dispute_id: 'd-1', reason: 'company_letter' }]);
  });
});

describe('quick re-dispute', () => {
  it.each([
    ['unanswered', { outcome: 'no_response' }],
    ['verified', { outcome: 'verified', responseReceivedAt: new Date('2026-08-01T00:00:00.000Z'), responseDocumentUrl: 'https://files.example/r.pdf' }],
  ])('refuses a collector letter that is %s', async (_name, answer) => {
    dbMock.select.mockReturnValueOnce(queryChain([{ ...collectorLetter, ...answer }]));
    const { POST } = await import('@/app/api/workspace/disputes/[id]/quick-redispute/route');

    const response = await POST(new NextRequest('http://localhost/x', { method: 'POST' }), { params: Promise.resolve({ id: 'd-1' }) });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'COMPANY_LETTER', error: expect.stringContaining('creditor or collector') });
    expect(generate).not.toHaveBeenCalled();
  });

  it.each(['verified', 'no_response'] as const)('recommends no bureau draft for a %s company letter', (outcome) => {
    const recommendation = getResponseReviewRecommendation({ outcome, currentRound: 1, bureau: 'transunion', newFacts: [], companyLetter: true });
    expect(recommendation).toMatchObject({ kind: 'no_further_action', title: 'Follow up with the company' });
  });
});

describe('other places a company letter could pass as a bureau dispute', () => {
  const add = (escalationPath: string) => decideAddToRound({
    item: { id: 'item-1', disposition: 'disputable', onTransunion: true, onExperian: false, onEquifax: false },
    bureaus: ['transunion'], reasonCode: 'not_mine', reasonText: 'x', evidenceDocumentIds: [], existingSelection: [],
    openDisputes: [{ negativeItemId: 'item-1', bureau: 'transunion', status: 'sent', escalationPath }],
    actorUserId: 'a', now: new Date(),
  });

  it('does not count an open collector letter as an open bureau dispute in the next round', () => {
    expect(add('collector').ok).toBe(true);
    expect(add('bureau')).toMatchObject({ ok: false, code: 'OPEN_DISPUTE' });
  });

  it('does not take a collector letter as the prior CRA dispute of a CFPB complaint', async () => {
    const { decideEscalation } = await import('@/lib/dispute-escalation-decision');
    const decision = decideEscalation({
      plan: { nextRound: 3, targetRecipient: 'cfpb', disputeType: 'fcra_violation_notice', methodology: 'factual', reasonCodes: [], customReason: 'x' },
      history: [{ id: 'd-1', clientId: 'client-1', negativeItemId: 'item-1', priorDisputeId: null, targetRecipient: 'collector', status: 'sent', sentAt: new Date('2026-01-01'), responseReceivedAt: null, citedFindings: null }],
    });
    expect(decision.kind).toBe('blocked');
  });

  it.each(['furnisher', 'collector', 'creditor'])('gives a letter to a %s 45 days before it is followed up', (path) => {
    expect(calculateDisputeDeadlines(new Date('2026-01-01T12:00:00.000Z'), path).escalationReadyAt.toISOString().slice(0, 10)).toBe('2026-02-15');
  });
});
