import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { clients, creditAccounts, disputes, evidencePackets, negativeItems } from '@/db/schema';

// Ticket 21 review: the quick form and the escalation runner, with the real history loader and letter generator.
const state = vi.hoisted(() => ({ disputeAnswers: [] as unknown[][], rows: new Map<unknown, unknown[]>() }));
const draftMock = vi.hoisted(() => vi.fn());
const createDraftMock = vi.hoisted(() => vi.fn());
const insertMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => {
  const db: Record<string, unknown> = {
    // The disputes table answers in call order; every other table answers with its rows.
    select: () => ({
      from: (table: unknown) => queryChain(table === disputes && state.disputeAnswers.length > 0 ? state.disputeAnswers.shift()! : state.rows.get(table) ?? []),
    }),
    update: () => queryChain(undefined),
    insert: () => ({ values: insertMock }),
  };
  db.transaction = async (run: (tx: unknown) => unknown) => run(db);
  return { db };
});
vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'admin-1', email: 'admin@example.com', role: 'super_admin' })) }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: vi.fn() }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => (handler: unknown) => handler }));
vi.mock('@/lib/rate-limit', () => ({ sensitiveLimiter: {} }));
vi.mock('@/lib/settings-service', () => ({
  upsertJsonSetting: vi.fn(),
  getLLMConfig: async () => ({ provider: 'custom', model: 'm', apiKey: 'test-key', maxTokens: 1000 }),
}));
vi.mock('@/lib/letter-rendering/provider-adapter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-rendering/provider-adapter')>()),
  generateLetterDraft: draftMock,
}));
vi.mock('@/lib/letter-generation-library', () => ({ selectLibraryForGeneration: vi.fn(async () => ({ chosen: null, score: 0, rationale: [], runnersUp: [] })) }));
vi.mock('@/lib/disputes/create-and-submit', () => ({ createDisputeDraft: createDraftMock, disputeRefusalResponse: () => null }));
vi.mock('@/lib/disputes/bureau-letter-reasons', () => ({
  bureauLetterReasons: async ({ reasonCodes }: { reasonCodes: string[] }) => ({
    reasonCodes, metro2Violations: ['The balance differs between bureaus.'],
    findingsByItem: { 'item-1': ['The balance differs between bureaus.'] }, reasonCodesByItem: {},
  }),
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
const item = vi.hoisted(() => ({ id: 'item-1', clientId: 'client-1', creditorName: 'Alpha Collections', originalCreditor: null, itemType: 'collection', amount: 50000, dateReported: null, disposition: 'disputable', account: null }));
vi.mock('@/lib/report-view/effective-items', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/report-view/effective-items')>()),
  loadClientNegativeItems: async () => new Map([['item-1', item]]),
  loadEffectiveNegativeItems: async () => [item],
  loadEffectiveNegativeItemsWithAccounts: async () => [item],
}));
vi.mock('@/lib/disputes/effective-account-number', () => ({ loadEffectiveAccountNumber: async () => '000043214321', loadEffectiveAccountNumbers: async () => new Map() }));
vi.mock('@/lib/client-documents/evidence', () => ({
  loadEvidenceDocuments: vi.fn(async (_client: unknown, ids: string[]) => ids.map(id => ({ id, fileType: 'bank_statement', fileName: `${id}.pdf` }))),
}));
vi.mock('@/lib/letter-findings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-findings')>()),
  collectItemFindings: async () => [],
}));
vi.mock('@/lib/next-round-store', () => ({ lockRoundItem: async () => item }));
vi.mock('@/lib/engagement-active', () => ({ lockRestorationEngagementShared: async () => null, soleActiveRestorationEngagementId: async () => null }));

const past = (extra: Record<string, unknown> = {}) => ({
  id: 'd1', clientId: 'client-1', bureau: 'experian', negativeItemId: 'item-1', itemKind: 'tradeline', itemId: 'item-1', round: 1,
  status: 'sent', disputeType: 'standard', methodology: 'factual', escalationPath: 'bureau', policyDecision: null,
  letterContextSnapshot: null, citedFindings: null, outcome: null, creditorName: null, accountNumber: null, trackingNumber: null,
  evidenceDocumentIds: null, serviceEngagementId: null, responseReceivedAt: null,
  sentAt: new Date('2026-01-05T12:00:00.000Z'), responseDeadline: new Date('2026-02-04T12:00:00.000Z'),
  escalationReadyAt: new Date('2026-02-05T12:00:00.000Z'), ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  state.disputeAnswers = [];
  state.rows.clear();
  state.rows.set(clients, [{ id: 'client-1', userId: null, firstName: 'Jane', lastName: 'Client' }]);
  draftMock.mockRejectedValue(new Error('no provider in tests'));
  createDraftMock.mockResolvedValue({ disputeId: 'dispute-9', revision: 1, serviceEngagementId: null });
  insertMock.mockResolvedValue(undefined);
});

describe('the quick form with new evidence', () => {
  it('encloses the documents, links the packet and saves the cited findings', async () => {
    const verified = past({ outcome: 'verified', responseReceivedAt: new Date('2026-02-01') });
    state.rows.set(disputes, [verified]);
    state.rows.set(evidencePackets, [{ id: 'p1', claimType: 'payment_record', documentIds: JSON.stringify(['doc-1']), disputeId: null }]);

    const { POST } = await import('@/app/api/workspace/disputes/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'client-1', negativeItemId: 'item-1', bureau: 'experian', disputeReason: 'Please look again.', reasonCodes: ['verification_required'], round: 2 }),
    }));
    const json = await response.json();

    expect(response.status).toBe(201);
    const saved = createDraftMock.mock.calls[0][0];
    expect(saved.letterContent).toContain('New documents I have enclosed');
    expect(saved.letterContent).toMatch(/Enclosures:[\s\S]*Bank Statement/i);
    expect(saved).toMatchObject({ enclosureIds: ['doc-1'], evidencePacketIds: ['p1'], citedFindings: ['The balance differs between bureaus.'], generatedByAi: false });
    expect(json.generation_source).toBe('template');
    expect(json.warnings.join(' ')).not.toMatch(/instead of AI/);
    expect(draftMock).not.toHaveBeenCalled();
  });

  it('says the template wrote a follow-up only when AI was asked for', async () => {
    state.rows.set(disputes, [past({ outcome: 'verified', responseReceivedAt: new Date('2026-02-01') })]);
    state.rows.set(evidencePackets, [{ id: 'p1', claimType: 'payment_record', documentIds: JSON.stringify(['doc-1']), disputeId: null }]);

    const { POST } = await import('@/app/api/workspace/disputes/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'client-1', negativeItemId: 'item-1', bureau: 'experian', disputeReason: 'Please look again.', reasonCodes: ['verification_required'], round: 2, generationMethod: 'ai' }),
    }));

    expect((await response.json()).warnings.join(' ')).toMatch(/template wrote it instead of AI/);
    expect(draftMock).not.toHaveBeenCalled();
  });
});

describe('the one-click re-dispute', () => {
  it('writes its draft from the template, with no AI provider and no AI notice', async () => {
    state.rows.set(disputes, [past({ outcome: 'no_response' })]);
    // The dispute itself, then no existing child, then its history.
    const due = past({ outcome: 'no_response' });
    state.disputeAnswers = [[due], [], [due]];

    const { POST } = await import('@/app/api/workspace/disputes/[id]/quick-redispute/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/d1/quick-redispute', { method: 'POST' }), { params: Promise.resolve({ id: 'd1' }) });
    const json = await response.json();

    expect(json).toMatchObject({ generation_source: 'template' });
    expect(createDraftMock.mock.calls[0][0]).toMatchObject({ generatedByAi: false });
    expect(createDraftMock.mock.calls[0][0].letterContent).toContain('On 1/5/2026, I sent you a written dispute');
    expect(json.warnings?.join(' ') ?? '').not.toMatch(/instead of AI/);
    expect(draftMock).not.toHaveBeenCalled();
  });
});

describe('the escalation runner', () => {
  const run = async () => (await import('@/lib/dispute-escalation-runner')).runDisputeEscalationAutomation({ dryRun: false });

  it('writes round 2 after no answer from the template, with the recorded dates', async () => {
    const due = past();
    // Due candidates, existing child, history, then the locked re-read and its child check.
    state.disputeAnswers = [[due], [], [due], [due], []];

    const result = await run();

    expect(result).toMatchObject({ escalated: 1, skipped: 0 });
    const saved = createDraftMock.mock.calls[0][0];
    expect(saved).toMatchObject({ disputeType: 'demand_deletion', generatedByAi: false });
    expect(saved.letterContent).toContain('On 1/5/2026, I sent you a written dispute');
    expect(saved.letterContent).toContain('The response deadline was 2/4/2026');
    expect(draftMock).not.toHaveBeenCalled();
    expect(insertMock.mock.calls[0][0].description).not.toMatch(/instead of AI/);
  });

  it('puts a possible earlier dispute in the review task, without naming the account', async () => {
    const due = past();
    const possible = past({ id: 'd0', negativeItemId: 'old-9', itemId: 'old-9', sentAt: new Date('2025-10-05T12:00:00.000Z'), responseDeadline: new Date('2025-11-04T12:00:00.000Z'),
      letterContextSnapshot: JSON.stringify({ items: [{ id: 'old-9', kind: 'tradeline', creditorName: 'Alpha Collections' }] }) });
    state.rows.set(negativeItems, [{ ...item, creditReportId: 'r2', creditAccountId: 'a2' }]);
    state.rows.set(creditAccounts, [{ id: 'a2', clientId: 'client-1', creditReportId: 'r2', bureau: 'experian', creditorName: 'Alpha Collections', originalCreditor: null, accountNumber: 'XXXX4321', tradelineKey: null, dateOpened: null, balance: 50000 }]);
    state.disputeAnswers = [[due], [], [possible, due], [due], []];

    expect(await run()).toMatchObject({ escalated: 1 });

    const { description } = insertMock.mock.calls[0][0];
    expect(description).toContain('A dispute sent on 10/5/2025 may be about this account.');
    expect(description).not.toContain('Alpha');
  });

  it('drafts nothing when a newer dispute of the item was verified', async () => {
    const due = past();
    const newer = past({ id: 'd2', sentAt: new Date('2026-03-05T12:00:00.000Z'), outcome: 'verified', responseReceivedAt: new Date('2026-03-20') });
    state.disputeAnswers = [[due], [], [due, newer]];

    const result = await run();

    expect(result).toMatchObject({ escalated: 0, skip_reasons: [{ dispute_id: 'd1', reason: 'newer_dispute_result' }] });
    expect(createDraftMock).not.toHaveBeenCalled();
  });
});
