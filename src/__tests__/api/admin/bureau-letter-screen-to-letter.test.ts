import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { clients, creditAccounts, disputes, negativeItems } from '@/db/schema';
import { buildLetterGenerationPayload } from '@/components/workspace/dispute-wizard/services/buildLetterGenerationPayload';
import type { LetterGenerationBuilderInput } from '@/components/workspace/dispute-wizard/types/letter-generation';
import type { NegativeItem } from '@/components/workspace/dispute-wizard/types';

// Ticket 21 end to end: what the wizard sends, through the route, to the printed letter.
// The database answers by table, so these tests do not depend on the route's query order.
const decryptDisputeMock = vi.hoisted(() => vi.fn((data: unknown) => data));
const rowsByTable = vi.hoisted(() => new Map<unknown, unknown[]>());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn() }));
const persistMock = vi.hoisted(() => vi.fn());
const generateLetterDraftMock = vi.hoisted(() => vi.fn());
const getLLMConfigMock = vi.hoisted(() => vi.fn());
const recordSensitiveReadMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'admin-1', email: 'admin@example.com', role: 'super_admin' })) }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: recordSensitiveReadMock }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => (handler: unknown) => handler }));
vi.mock('@/lib/rate-limit', () => ({ sensitiveLimiter: {} }));
vi.mock('@/lib/db-encryption', () => {
  const same = (data: unknown) => data;
  const readable = (value: string | null | undefined) => (typeof value === 'string' && value.trim() && value.trim() !== '[decryption-failed]' ? value : null);
  return { DECRYPTION_FAILED: '[decryption-failed]', readableAccountNumber: readable, accountNumberFields: (value: string | null | undefined) => ({ accountNumber: readable(value) }), readableCreditorName: readable, readableDecryptedValue: readable, decryptNegativeItemData: same, decryptCreditAccountData: same, decryptClientData: same, decryptDisputeData: decryptDisputeMock, decryptSnapshotItem: same, decryptPersonalInfoDisputeData: same };
});
vi.mock('@/lib/letter-findings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-findings')>()),
  loadLetterFindings: async () => [],
}));
vi.mock('@/lib/high-risk-claim-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/high-risk-claim-gate')>()),
  decideHighRiskClaims: vi.fn(async () => ({
    kind: 'approved',
    policyDecision: { approved: true, reasonCodes: ['verification_required'], requiredEvidence: [], claimRisk: 'ordinary', targetRecipient: 'bureau', violations: [] },
    evidencePacketIds: [],
  })),
}));
vi.mock('@/lib/parser-review-gate', () => ({ requireLatestApprovedReportForClient: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/letter-consumer-identity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-consumer-identity')>()),
  tryLoadLetterConsumerIdentity: vi.fn(async () => ({ ok: true, identity: { fullName: 'Jane Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207' } })),
}));
vi.mock('@/lib/letter-generation-library', () => ({ selectLibraryForGeneration: vi.fn(async () => ({ chosen: null, score: 0, rationale: [], runnersUp: [] })) }));
vi.mock('@/lib/dispute-draft-generator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dispute-draft-generator')>()),
  persistGeneratedDisputeDraft: persistMock,
}));
vi.mock('@/lib/settings-service', () => ({ getLLMConfig: getLLMConfigMock }));
vi.mock('@/lib/letter-rendering/provider-adapter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-rendering/provider-adapter')>()),
  generateLetterDraft: generateLetterDraftMock,
}));


async function generate(body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
  const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/generate-letter', { method: 'POST', body: JSON.stringify(body) }));
  return { status: response.status, json: await response.json() };
}

beforeEach(() => {
  vi.clearAllMocks();
  rowsByTable.clear();
  rowsByTable.set(clients, [{ id: 'client-1', userId: null, firstName: 'Jane', lastName: 'Client' }]);
  dbMock.select.mockImplementation(() => ({ from: (table: unknown) => queryChain(rowsByTable.get(table) ?? []) }));
  dbMock.update.mockImplementation(() => queryChain(undefined));
  dbMock.insert.mockImplementation(() => queryChain(undefined));
  persistMock.mockResolvedValue({ disputeId: 'dispute-9', revision: 1, serviceEngagementId: null });
  getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: 'test-key', maxTokens: 1000 });
  generateLetterDraftMock.mockRejectedValue(new Error('no provider in tests'));
});

const items = vi.hoisted(() => [
  { id: 'neg-1', clientId: 'client-1', creditorName: 'Bank One', originalCreditor: null, itemType: 'collection', amount: null, dateReported: null, disposition: 'disputing', riskSeverity: 'high' },
  { id: 'neg-2', clientId: 'client-1', creditorName: 'Bank Two', originalCreditor: null, itemType: 'collection', amount: null, dateReported: null, disposition: 'disputing', riskSeverity: 'high' },
]);
vi.mock('@/lib/report-view/effective-items', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/report-view/effective-items')>()),
  findNotDisputingItemIds: async () => [],
  loadClientNegativeItems: async (_clientId: string, ids: string[]) => new Map(items.filter(item => ids.includes(item.id)).map(item => [item.id, item])),
  loadEffectiveNegativeItems: async ({ ids }: { ids: string[] }) => items.filter(item => ids.includes(item.id)),
}));
vi.mock('@/lib/disputes/effective-account-number', () => ({
  loadEffectiveAccountNumbers: async () => new Map([['neg-1', '00001111'], ['neg-2', '00002222']]),
  loadEffectiveAccountNumber: async () => null,
}));
vi.mock('@/lib/disputes/bureau-letter-reasons', () => ({
  bureauLetterReasons: async ({ reasonCodes }: { reasonCodes: string[] }) => ({
    reasonCodes, metro2Violations: ['Bank One finding.', 'Bank Two finding.'],
    findingsByItem: { 'neg-1': ['Bank One finding.'], 'neg-2': ['Bank Two finding.'] },
    reasonCodesByItem: {},
  }),
}));
vi.mock('@/lib/new-facts', () => ({ loadNewFacts: async () => [], citedInChain: () => new Set<string>() }));

const past = (id: string, itemId: string, sent: string, extra: Record<string, unknown> = {}) => ({
  id, clientId: 'client-1', bureau: 'experian', negativeItemId: itemId, itemKind: 'tradeline', itemId, disputeType: 'standard',
  escalationPath: 'bureau', policyDecision: null, letterContextSnapshot: null, citedFindings: null, outcome: null,
  sentAt: new Date(`${sent}T12:00:00.000Z`), responseDeadline: new Date('2026-05-01T12:00:00.000Z'), responseReceivedAt: null,
  trackingNumber: null, ...extra,
});

const tradeline = (id: string, creditor_name: string): NegativeItem => ({
  id, creditor_name, original_creditor: null, account_number: '9999', item_type: 'collection', amount: null, date_reported: null,
  bureau: 'combined', on_experian: true, on_transunion: false, on_equifax: false, risk_severity: 'high', recommended_action: 'dispute',
} as unknown as NegativeItem);

/** The request the wizard sends for a combined Experian letter about both accounts. */
function wizardBody(extra: Partial<LetterGenerationBuilderInput> = {}) {
  const plan = buildLetterGenerationPayload({
    selectedClientId: 'client-1', negativeItems: [tradeline('neg-1', 'Bank One'), tradeline('neg-2', 'Bank Two')], selectedItems: ['neg-1', 'neg-2'],
    personalInfoItems: [], selectedPersonalItems: [], inquiryItems: [], selectedInquiryItems: [], generationMethod: 'template',
    selectedReasonCodes: [], effectiveAnalyses: [], effectiveSummary: null, selectedMethodology: 'factual', selectedBureaus: ['experian'],
    targetRecipient: 'bureau', selectedDisputeType: 'standard', disputeRound: 1, customReason: '', combineItemsPerBureau: true,
    selectedEvidenceIds: [], requestManualReview: false, getInstructionText: () => '', hasItemInstruction: () => false,
    getItemReasonCode: () => 'verification_required', itemAppearsOnBureau: (_item, bureau) => bureau === 'experian', ...extra,
  });
  return plan.requests[0].body as unknown as Record<string, unknown>;
}

describe('wizard to printed bureau letter', () => {
  it('writes each account from its own recorded history and typed facts', async () => {
    rowsByTable.set(disputes, [
      past('d1', 'neg-1', '2026-03-02', { outcome: 'verified', trackingNumber: 'TRK-ONE' }),
      past('d2', 'neg-2', '2026-04-01'),
      past('cfpb', 'neg-1', '2026-06-01', { escalationPath: 'cfpb' }),
      past('company', 'neg-2', '2026-06-02', { escalationPath: 'collector' }),
      past('other-client', 'neg-1', '2026-06-03', { clientId: 'client-2' }),
      past('other-bureau', 'neg-2', '2026-06-04', { bureau: 'equifax' }),
      past('unsent', 'neg-1', '2026-06-05', { sentAt: null }),
    ]);

    const { status, json } = await generate(wizardBody({
      staffFacts: { 'neg-2:experian': { field: 'balance', reported: '$500', accurate: '$0', frivolousReason: '' } },
    }));

    expect(status).toBe(200);
    const [first, second] = (json.letter_content as string).split('Account: ').slice(1);
    expect(first).toContain('Bank One (account number ****1111)');
    expect(first).toContain('On 3/2/2026, I sent you a written dispute about this account (tracking number TRK-ONE).');
    expect(first).toContain('611(a)(7)');
    expect(first).toContain('Bank One finding.');
    expect(first).not.toContain('Balance is reported as');
    expect(second).toContain('On 4/1/2026');
    expect(second).toContain('The response deadline was 5/1/2026');
    expect(second).toContain('Balance is reported as $500. The accurate information is $0.');
    expect(second).toContain('Bank Two finding.');
    expect(json.letter_content).not.toMatch(/6\/[1-5]\/2026|Template:/);
    expect(persistMock.mock.calls[0][0].items).toEqual([
      expect.objectContaining({ id: 'neg-1', bureauTemplate: 'method_of_verification', staffFacts: undefined }),
      expect.objectContaining({ id: 'neg-2', bureauTemplate: 'missed_deadline', staffFacts: { wrongField: { field: 'balance', reported: '$500', accurate: '$0' } } }),
    ]);
  });

  it.each(['template', 'ai'] as const)('refuses with 422 and writes nothing while a deadline is open (%s)', async (generationMethod) => {
    rowsByTable.set(disputes, [past('d1', 'neg-1', '2026-09-01', { responseDeadline: new Date('2099-01-05T12:00:00.000Z') })]);

    const { status, json } = await generate(wizardBody({ generationMethod }));

    expect(status).toBe(422);
    expect(json).toMatchObject({ code: 'BUREAU_TEMPLATE_REFUSED', missing_fact: 'passed deadline' });
    expect(json.error).toContain('1/5/2099');
    expect(persistMock).not.toHaveBeenCalled();
    expect(generateLetterDraftMock).not.toHaveBeenCalled();
  });

  it.each(['disputeId', 'dispute_id'])('does not let the request leave a sent dispute out of the history (%s)', async (key) => {
    rowsByTable.set(disputes, [past('d1', 'neg-1', '2026-09-01', { responseDeadline: new Date('2099-01-05T12:00:00.000Z') })]);
    const { status, json } = await generate({ ...wizardBody(), [key]: 'd1' });
    expect(status).toBe(422);
    expect(json).toMatchObject({ missing_fact: 'passed deadline' });
  });

  it('refuses an item as obsolete only when that item was disputed as obsolete', async () => {
    const codes = (byItem: Record<string, string>) => ({ getItemReasonCode: (id: string) => byItem[id] });
    expect((await generate(wizardBody(codes({ 'neg-1': 'obsolete', 'neg-2': 'verification_required' })))).json).toMatchObject({ missing_fact: 'reporting-period end', error: expect.stringContaining('Bank One') });
    const swapped = await generate(wizardBody(codes({ 'neg-1': 'verification_required', 'neg-2': 'obsolete' })));
    expect(swapped.json.error).toContain('Bank Two');
    expect(swapped.json.error).not.toContain('Bank One');
  });

  it('asks for a reason for an account left out of the per-item list, rather than applying another\u2019s', async () => {
    const body = wizardBody({ getItemReasonCode: (id: string) => id === 'neg-1' ? 'obsolete' : 'verification_required' });
    const { json } = await generate({ ...body, reasonCodesByItem: { 'neg-2': ['verification_required'] } });
    expect(json).toMatchObject({ code: 'REASON_REQUIRED', error: expect.stringContaining('Bank One') });
  });

  it('masks a full account number typed as a fact', async () => {
    const { json } = await generate(wizardBody({
      staffFacts: { 'neg-1:experian': { field: 'account number', reported: '4111 1111 1111 1234', accurate: 'none', frivolousReason: '' } },
    }));
    expect(json.letter_content).toContain('Account number is reported as ending in 1234.');
    expect(json.letter_content).not.toContain('4111');
  });

  it.each([
    [{ bureauTemplateFacts: { earlierDispute: { date: '2026-01-01' } } }],
    [{ staffFactsByItem: { 'neg-1': { newFacts: ['x'] } } }],
    [{ staffFactsByItem: { 'neg-1': { wrongField: { field: 'a', reported: 'b', accurate: 'c' }, deadline: '2026-01-01' } } }],
  ])('refuses recorded facts sent by the browser: %j', async (extra) => {
    const { status } = await generate({ ...wizardBody(), ...extra });
    expect(status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it('returns the combined dispute id and date on refusal, then accepts the answer with that id and refuses when a newer dispute is sent', async () => {
    const combined = (id: string, sent: string) => past(id, 'neg-1', sent, {
      negativeItemId: null,
      itemId: null,
      outcome: 'updated',
      responseReceivedAt: new Date(`${sent}T12:00:00.000Z`),
      letterContextSnapshot: JSON.stringify({ items: [{ id: 'neg-1', kind: 'tradeline' }, { id: 'neg-2', kind: 'tradeline' }] }),
    });
    rowsByTable.set(disputes, [combined('d-comb-1', '2026-10-01')]);

    // Step 1: initial refusal returns open questions for both items in the combined dispute
    const first = await generate(wizardBody());
    expect(first.status).toBe(422);
    expect(first.json).toMatchObject({
      code: 'BUREAU_TEMPLATE_REFUSED',
      missing_fact: 'response result',
      history_questions: [
        { item_id: 'neg-1', bureau: 'experian', question: 'earlier_result', disputes: [{ id: 'd-comb-1', sent_date: '2026-10-01' }] },
        { item_id: 'neg-2', bureau: 'experian', question: 'earlier_result', disputes: [{ id: 'd-comb-1', sent_date: '2026-10-01' }] },
      ],
    });
    expect(persistMock).not.toHaveBeenCalled();

    // Step 2: wizard sends answers tied to d-comb-1 -> generates the letter
    const questions = {
      'neg-1:experian': { earlierResult: { disputes: [{ id: 'd-comb-1', sentDate: '2026-10-01' }] } },
      'neg-2:experian': { earlierResult: { disputes: [{ id: 'd-comb-1', sentDate: '2026-10-01' }] } },
    };
    const staffFacts = {
      'neg-1:experian': { field: '', reported: '', accurate: '', frivolousReason: '', earlierResult: 'verified' as const },
      'neg-2:experian': { field: '', reported: '', accurate: '', frivolousReason: '', earlierResult: 'updated' as const },
    };
    const ok = await generate(wizardBody({ staffFacts, historyQuestions: questions }));
    expect(ok.status).toBe(200);
    expect(ok.json.letter_content).toContain('611(a)(7)');
    expect(persistMock.mock.calls[0][0].items).toEqual([
      expect.objectContaining({ id: 'neg-1', staffFacts: { earlierResult: { disputeId: 'd-comb-1', result: 'verified' } } }),
      expect.objectContaining({ id: 'neg-2', staffFacts: { earlierResult: { disputeId: 'd-comb-1', result: 'updated' } } }),
    ]);

    // Step 3: a newer combined dispute was sent while the tab stayed open -> old ids are refused with new date
    persistMock.mockClear();
    rowsByTable.set(disputes, [combined('d-comb-1', '2026-10-01'), combined('d-comb-2', '2026-11-02')]);
    const stale = await generate(wizardBody({ staffFacts, historyQuestions: questions }));
    expect(stale.status).toBe(422);
    expect(stale.json).toMatchObject({
      code: 'BUREAU_TEMPLATE_REFUSED',
      missing_fact: 'response result',
      error: expect.stringMatching(/history changed.*11\/2\/2026/i),
      history_questions: [
        { item_id: 'neg-1', bureau: 'experian', question: 'earlier_result', disputes: [{ id: 'd-comb-2', sent_date: '2026-11-02' }], history_changed: true },
        { item_id: 'neg-2', bureau: 'experian', question: 'earlier_result', disputes: [{ id: 'd-comb-2', sent_date: '2026-11-02' }], history_changed: true },
      ],
    });
    expect(persistMock).not.toHaveBeenCalled();
  });

  it('returns uncertain match ids on refusal, accepts when all are covered, and refuses when a new match is uncovered', async () => {
    rowsByTable.set(negativeItems, [
      { id: 'old-1', clientId: 'client-1', creditReportId: 'r1', creditAccountId: 'a1', creditorName: 'Bank One', originalCreditor: null, amount: 50000 },
      { id: 'neg-1', clientId: 'client-1', creditReportId: 'r2', creditAccountId: 'a2', creditorName: 'Bank One', originalCreditor: null, amount: 50000 },
    ]);
    rowsByTable.set(creditAccounts, [
      { id: 'a1', clientId: 'client-1', creditReportId: 'r1', bureau: 'experian', creditorName: 'Bank One', originalCreditor: null, accountNumber: 'XXXX1111', tradelineKey: null, dateOpened: new Date('2024-03-10'), balance: 50000 },
      { id: 'a2', clientId: 'client-1', creditReportId: 'r2', bureau: 'experian', creditorName: 'Bank One', originalCreditor: null, accountNumber: null, tradelineKey: null, dateOpened: null, balance: 50000 },
    ]);
    const openMatch = (id: string, sent: string) => past(id, 'old-1', sent, { responseDeadline: new Date('2099-01-05T12:00:00.000Z') });
    rowsByTable.set(disputes, [openMatch('u1', '2026-10-01')]);

    // Refusal names u1
    const first = await generate(wizardBody({ selectedItems: ['neg-1'] }));
    expect(first.status).toBe(422);
    expect(first.json).toMatchObject({
      code: 'BUREAU_TEMPLATE_REFUSED',
      missing_fact: 'passed deadline',
      history_questions: [
        { item_id: 'neg-1', bureau: 'experian', question: 'different_item', disputes: [{ id: 'u1', sent_date: '2026-10-01' }] },
      ],
    });

    // Answering with u1 succeeds
    const questions = { 'neg-1:experian': { differentItem: { disputes: [{ id: 'u1', sentDate: '2026-10-01' }] } } };
    const staffFacts = { 'neg-1:experian': { field: '', reported: '', accurate: '', frivolousReason: '', differentItem: true } };
    const ok = await generate(wizardBody({ selectedItems: ['neg-1'], staffFacts, historyQuestions: questions }));
    expect(ok.status).toBe(200);
    // The certain history (none) is saved with the answer, to compare before the letter goes out.
    expect(persistMock).toHaveBeenCalledWith(expect.objectContaining({
      items: [expect.objectContaining({ historyBasis: { disputeIds: [], lastOutcome: null } })],
    }));

    // A second possible match u2 is sent in between -> u1 alone is refused and both are returned
    persistMock.mockClear();
    rowsByTable.set(disputes, [openMatch('u1', '2026-10-01'), openMatch('u2', '2026-11-15')]);
    const uncovered = await generate(wizardBody({ selectedItems: ['neg-1'], staffFacts, historyQuestions: questions }));
    expect(uncovered.status).toBe(422);
    expect(uncovered.json).toMatchObject({
      code: 'BUREAU_TEMPLATE_REFUSED',
      error: expect.stringMatching(/history changed.*11\/15\/2026/i),
      history_questions: [
        {
          item_id: 'neg-1',
          bureau: 'experian',
          question: 'different_item',
          disputes: [
            { id: 'u1', sent_date: '2026-10-01' },
            { id: 'u2', sent_date: '2026-11-15' },
          ],
          history_changed: true,
        },
      ],
    });
    expect(persistMock).not.toHaveBeenCalled();
  });

  it.each([
    ['bare string earlierResult', { earlierResult: 'verified' }],
    ['object earlierResult without disputeId', { earlierResult: { result: 'verified' } }],
    ['bare boolean differentItem', { differentItem: true }],
    ['object differentItem with empty disputeIds', { differentItem: { disputeIds: [] } }],
    ['another client disputeId in earlierResult', { earlierResult: { disputeId: 'foreign-dispute', result: 'verified' } }],
    ['another client disputeId in differentItem', { differentItem: { disputeIds: ['foreign-dispute'] } }],
  ])('refuses %s with 422 without leaking another client data', async (_name, itemFacts) => {
    rowsByTable.set(disputes, [
      past('foreign-dispute', 'neg-1', '2026-07-04', { clientId: 'client-2', outcome: 'updated' }),
    ]);
    const { status, json } = await generate({ ...wizardBody({ selectedItems: ['neg-1'] }), staffFactsByItem: { 'neg-1': itemFacts } });
    expect(status).toBe(422);
    expect(json).toMatchObject({ code: 'BUREAU_TEMPLATE_REFUSED' });
    expect(JSON.stringify(json)).not.toContain('7/4/2026');
    expect(JSON.stringify(json)).not.toContain('foreign-dispute');
    expect(persistMock).not.toHaveBeenCalled();
  });

  it('allows answering a different_item question up to MAX_HISTORY_QUESTION_DISPUTE_IDS and never emits an unanswerable question above the cap', async () => {
    const { MAX_HISTORY_QUESTION_DISPUTE_IDS } = await import('@/lib/bureau-letter-templates');
    rowsByTable.set(negativeItems, [
      { id: 'old-1', clientId: 'client-1', creditReportId: 'r1', creditAccountId: 'a1', creditorName: 'Bank One', originalCreditor: null, amount: 50000 },
      { id: 'neg-1', clientId: 'client-1', creditReportId: 'r2', creditAccountId: 'a2', creditorName: 'Bank One', originalCreditor: null, amount: 50000 },
    ]);
    rowsByTable.set(creditAccounts, [
      { id: 'a1', clientId: 'client-1', creditReportId: 'r1', bureau: 'experian', creditorName: 'Bank One', originalCreditor: null, accountNumber: 'XXXX1111', tradelineKey: null, dateOpened: new Date('2024-03-10'), balance: 50000 },
      { id: 'a2', clientId: 'client-1', creditReportId: 'r2', bureau: 'experian', creditorName: 'Bank One', originalCreditor: null, accountNumber: null, tradelineKey: null, dateOpened: null, balance: 50000 },
    ]);
    const makeOpen = (count: number) => Array.from({ length: count }, (_, index) =>
      past(`u-${index + 1}`, 'old-1', '2026-10-01', { responseDeadline: new Date('2099-01-05T12:00:00.000Z') }));

    // Exactly at the cap: question is emitted with all ids and answering with all ids succeeds (never 400).
    rowsByTable.set(disputes, makeOpen(MAX_HISTORY_QUESTION_DISPUTE_IDS));
    const atCapRefusal = await generate(wizardBody({ selectedItems: ['neg-1'] }));
    expect(atCapRefusal.status).toBe(422);
    const capDisputes = (atCapRefusal.json.history_questions as Array<{ disputes: Array<{ id: string; sent_date: string }> }>)[0].disputes;
    expect(capDisputes).toHaveLength(MAX_HISTORY_QUESTION_DISPUTE_IDS);

    const questions = {
      'neg-1:experian': {
        differentItem: { disputes: capDisputes.map(d => ({ id: d.id, sentDate: d.sent_date })) },
      },
    };
    const staffFacts = { 'neg-1:experian': { field: '', reported: '', accurate: '', frivolousReason: '', differentItem: true } };
    const accepted = await generate(wizardBody({ selectedItems: ['neg-1'], staffFacts, historyQuestions: questions }));
    expect(accepted.status).toBe(200);

    // Above the cap: refusal never returns a question with > MAX_HISTORY_QUESTION_DISPUTE_IDS ids.
    persistMock.mockClear();
    rowsByTable.set(disputes, makeOpen(MAX_HISTORY_QUESTION_DISPUTE_IDS + 5));
    const aboveCapRefusal = await generate(wizardBody({ selectedItems: ['neg-1'] }));
    expect(aboveCapRefusal.status).toBe(422);
    expect(aboveCapRefusal.json.history_questions).toBeUndefined();
    expect(persistMock).not.toHaveBeenCalled();
  });
});
