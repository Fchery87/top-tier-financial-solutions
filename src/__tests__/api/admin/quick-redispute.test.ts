vi.mock('@/lib/disputes/bureau-letter-facts', () => import('@/__tests__/fixtures/bureau-letter-no-history'));
vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
}));

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const selectLibraryForGenerationMock = vi.hoisted(() => vi.fn());
const requireLatestApprovedReportForClientMock = vi.hoisted(() => vi.fn());
const generateUniqueDisputeLetterMock = vi.hoisted(() => vi.fn());
const persistGeneratedDisputeDraftMock = vi.hoisted(() => vi.fn());
const loadNewFactsMock = vi.hoisted(() => vi.fn());
const loadEvidenceDocumentsMock = vi.hoisted(() => vi.fn());

const loadLetterFindingsMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/letter-findings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-findings')>()),
  loadLetterFindings: loadLetterFindingsMock,
}));
vi.mock('@/db/client', () => ({ db: dbMock }));
// The analysis of the items is tested in letter-routes-effective-items; these tests control the findings directly.
vi.mock('@/lib/disputes/item-analysis', () => ({ analyzeItemsForBureau: async () => [] }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/letter-generation-library', () => ({ selectLibraryForGeneration: selectLibraryForGenerationMock }));
vi.mock('@/lib/parser-review-gate', () => ({ requireLatestApprovedReportForClient: requireLatestApprovedReportForClientMock }));
vi.mock('@/lib/ai-letter-generator', () => ({ generateUniqueDisputeLetter: generateUniqueDisputeLetterMock }));
vi.mock('@/lib/dispute-draft-generator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dispute-draft-generator')>()),
  persistGeneratedDisputeDraft: persistGeneratedDisputeDraftMock,
}));
vi.mock('@/lib/client-documents/evidence', () => ({ loadEvidenceDocuments: loadEvidenceDocumentsMock }));
vi.mock('@/lib/new-facts', () => ({ loadNewFacts: loadNewFactsMock, citedInChain: () => new Set<string>() }));
vi.mock('@/lib/dispute-escalation-decision', () => ({
  decideEscalation: vi.fn(),
  loadDisputeChain: vi.fn(),
}));

function selectResult(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(rows),
      }),
    }),
  };
}

// The Effective account number lookup is covered with real corrections in letter-routes-effective-items.test.ts.
const loadEffectiveAccountNumberMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/disputes/effective-account-number', () => ({
  loadEffectiveAccountNumbers: async () => new Map<string, string | null>(),
  loadEffectiveAccountNumber: loadEffectiveAccountNumberMock,
}));

describe('POST /api/workspace/disputes/[id]/quick-redispute', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    loadEffectiveAccountNumberMock.mockResolvedValue(null);
    requireCapabilityMock.mockResolvedValue({ id: 'admin-1' });
    requireLatestApprovedReportForClientMock.mockResolvedValue({ allowed: true });
    selectLibraryForGenerationMock.mockResolvedValue({ selection: 'fixture' });
    generateUniqueDisputeLetterMock.mockResolvedValue({ letter: 'Generated letter', source: 'ai' });
    persistGeneratedDisputeDraftMock.mockResolvedValue({ disputeId: 'draft-1' });
    loadNewFactsMock.mockResolvedValue([]);
    loadLetterFindingsMock.mockResolvedValue([]);
  });

  it('creates a Round 3 new-evidence bureau draft when the verified item has unused evidence', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/[id]/quick-redispute/route');
    loadNewFactsMock.mockResolvedValue([{ description: 'client-supplied payment record evidence (1 document) not included in an earlier dispute', evidencePacketId: 'packet-9', documentIds: ['doc-1'] }]);
    loadEvidenceDocumentsMock.mockResolvedValue([{ id: 'doc-1', fileType: 'bank_statement', fileName: 'march.pdf' }]);
    dbMock.select
      .mockReturnValueOnce(selectResult([{
        id: 'dispute-2',
        clientId: 'client-1',
        serviceEngagementId: 'eng-5',
        negativeItemId: 'item-1',
        bureau: 'experian',
        round: 2,
        outcome: 'verified',
        responseDeadline: new Date('2026-02-01T00:00:00.000Z'),
        responseReceivedAt: new Date('2026-02-01T00:00:00.000Z'),
        responseDocumentUrl: 'https://files.example/verified.pdf',
        analysisConfidence: null,
        autoSelected: false,
      }]))
      .mockReturnValueOnce(selectResult([]))
      .mockReturnValueOnce(selectResult([{ id: 'client-1', firstName: 'Test', lastName: 'Client' }]))
      .mockReturnValueOnce(queryChain([{ id: 'item-1', creditorName: 'Fixture Bank', originalCreditor: null, creditAccountId: null, itemType: 'collection', amount: null, dateReported: null }]))
      // loadEffectiveNegativeItems: no live corrections
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) })
      .mockReturnValueOnce(selectResult([{ firstName: 'Test', lastName: 'Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zipCode: '12207', dateOfBirth: null, ssnLast4: null }]))
      // The named engagement is validated (the client's own credit restoration engagement) before the draft is written.
      .mockReturnValueOnce(selectResult([{ clientId: 'client-1', serviceType: 'credit_restoration' }]))
      .mockReturnValueOnce(selectResult([{ id: 'draft-1', round: 3, disputeType: 'new_evidence', status: 'draft' }]));

    const response = await POST(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-2/quick-redispute', { method: 'POST' }),
      { params: Promise.resolve({ id: 'dispute-2' }) },
    );

    expect(response.status).toBe(200);
    expect(loadNewFactsMock).toHaveBeenCalledWith({ clientId: 'client-1', negativeItemId: 'item-1', bureau: 'experian', cited: new Set() });
    expect(generateUniqueDisputeLetterMock).toHaveBeenCalledWith(expect.objectContaining({
      round: 3,
      targetRecipient: 'bureau',
      disputeType: 'new_evidence',
      reasonCodes: ['previously_disputed', 'new_evidence'],
    }));
    // The new-fact packet's documents are enclosed in the letter, owned-by-client lookup only.
    expect(loadEvidenceDocumentsMock).toHaveBeenCalledWith({ id: 'client-1' }, ['doc-1']);
    expect(generateUniqueDisputeLetterMock).toHaveBeenCalledWith(expect.objectContaining({
      enclosures: [{ documentType: 'bank_statement', documentName: expect.any(String) }],
    }));
    expect(persistGeneratedDisputeDraftMock).toHaveBeenCalledWith(expect.objectContaining({
      escalationPath: 'bureau',
      evidencePacketIds: ['packet-9'],
      // The re-dispute stays on the prior letter's engagement.
      serviceEngagementId: 'eng-5',
    }));
  });

  it("adds the bureau's own cross-bureau finding to a method-of-verification letter", async () => {
    const { POST } = await import('@/app/api/workspace/disputes/[id]/quick-redispute/route');
    loadLetterFindingsMock.mockResolvedValue([{
      tier: 'objective',
      reasonCode: 'dofd_cross_bureau_mismatch',
      text: 'You report the date of first delinquency of this account as 3/2019, but TransUnion reports 1/2018.',
    }]);
    dbMock.select
      .mockReturnValueOnce(selectResult([{
        id: 'dispute-1', clientId: 'client-1', negativeItemId: 'item-1', bureau: 'experian', round: 1, outcome: 'verified',
        responseDeadline: new Date('2026-02-01T00:00:00.000Z'), responseReceivedAt: new Date('2026-02-01T00:00:00.000Z'),
        responseDocumentUrl: 'https://files.example/verified.pdf', analysisConfidence: null, autoSelected: false,
      }]))
      .mockReturnValueOnce(selectResult([]))
      .mockReturnValueOnce(selectResult([{ id: 'client-1', firstName: 'Test', lastName: 'Client' }]))
      .mockReturnValueOnce(queryChain([{ id: 'item-1', creditorName: 'Fixture Bank', originalCreditor: null, creditAccountId: 'acct-ex', itemType: 'collection', amount: null, dateReported: null }]))
      // loadEffectiveNegativeItems: no live corrections
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) })
      .mockReturnValueOnce(selectResult([{ firstName: 'Test', lastName: 'Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zipCode: '12207', dateOfBirth: null, ssnLast4: null }]))
      .mockReturnValueOnce(selectResult([{ id: 'draft-1', round: 2, disputeType: 'method_of_verification', status: 'draft' }]));

    const response = await POST(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1/quick-redispute', { method: 'POST' }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );

    expect(response.status).toBe(200);
    expect(loadLetterFindingsMock).toHaveBeenCalledWith({ clientId: 'client-1', negativeItemIds: ['item-1'], bureau: 'experian' });
    expect(generateUniqueDisputeLetterMock).toHaveBeenCalledWith(expect.objectContaining({
      reasonCodes: ['previously_disputed', 'request_verification_method', 'dofd_cross_bureau_mismatch'],
      metro2Violations: ['You report the date of first delinquency of this account as 3/2019, but TransUnion reports 1/2018.'],
    }));
  });

  it('refuses to draft when the saved account number cannot be read', async () => {
    const { AccountNumberUnreadableError } = await import('@/lib/disputes/account-number-refusal');
    const { POST } = await import('@/app/api/workspace/disputes/[id]/quick-redispute/route');
    loadEffectiveAccountNumberMock.mockRejectedValue(new AccountNumberUnreadableError());
    dbMock.select
      .mockReturnValueOnce(selectResult([{
        id: 'dispute-1', clientId: 'client-1', negativeItemId: 'item-1', bureau: 'experian', round: 1, outcome: 'verified',
        responseDeadline: new Date('2026-02-01T00:00:00.000Z'), responseReceivedAt: new Date('2026-02-01T00:00:00.000Z'),
        responseDocumentUrl: 'https://files.example/verified.pdf', analysisConfidence: null, autoSelected: false,
      }]))
      .mockReturnValueOnce(selectResult([]))
      .mockReturnValueOnce(selectResult([{ id: 'client-1', firstName: 'Test', lastName: 'Client' }]))
      .mockReturnValueOnce(queryChain([{ id: 'item-1', creditorName: 'Fixture Bank', originalCreditor: null, creditAccountId: 'acct-ex', itemType: 'collection', amount: null, dateReported: null }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) })
      .mockReturnValueOnce(selectResult([{ firstName: 'Test', lastName: 'Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zipCode: '12207', dateOfBirth: null, ssnLast4: null }]));

    const response = await POST(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1/quick-redispute', { method: 'POST' }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({ code: 'ACCOUNT_NUMBER_UNREADABLE' });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
  });

  it('rejects a no-response draft before the response deadline', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/[id]/quick-redispute/route');
    dbMock.select.mockReturnValue({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{
      id: 'dispute-1',
      outcome: 'no_response',
      responseDeadline: new Date('2099-02-01T00:00:00.000Z'),
      responseReceivedAt: null,
      responseDocumentUrl: null,
    }]) }) }) });

    const response = await POST(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1/quick-redispute', { method: 'POST' }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'No-response escalation is available only after the response deadline has elapsed',
    });
  });

  it.each([
    { outcome: 'verified', responseReceivedAt: new Date('2026-02-01T00:00:00.000Z'), responseDocumentUrl: 'https://files.example/verified.pdf', disputeType: 'method_of_verification', reasonCode: 'request_verification_method' },
    { outcome: 'no_response', responseReceivedAt: null, responseDocumentUrl: null, disputeType: 'demand_deletion', reasonCode: 'demand_deletion' },
  ] as const)('creates a Round 2 draft after an eligible $outcome response review', async ({ outcome, responseReceivedAt, responseDocumentUrl, disputeType, reasonCode }) => {
    const { POST } = await import('@/app/api/workspace/disputes/[id]/quick-redispute/route');
    const currentDispute = {
      id: 'dispute-1',
      clientId: 'client-1',
      negativeItemId: 'item-1',
      bureau: 'experian',
      round: 1,
      outcome,
      responseDeadline: new Date('2026-02-01T00:00:00.000Z'),
      responseReceivedAt,
      responseDocumentUrl,
      analysisConfidence: null,
      autoSelected: false,
    };
    dbMock.select
      .mockReturnValueOnce(selectResult([currentDispute]))
      .mockReturnValueOnce(selectResult([]))
      .mockReturnValueOnce(selectResult([{ id: 'client-1', firstName: 'Test', lastName: 'Client' }]))
      .mockReturnValueOnce(queryChain([{
        id: 'item-1',
        creditorName: 'Fixture Bank',
        originalCreditor: null,
        creditAccountId: null,
        itemType: 'collection',
        amount: null,
        dateReported: null,
      }]))
      // loadEffectiveNegativeItems: no live corrections
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      })
      .mockReturnValueOnce(selectResult([{ firstName: 'Test', lastName: 'Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zipCode: '12207', dateOfBirth: null, ssnLast4: null }]))
      .mockReturnValueOnce(selectResult([{
        id: 'draft-1',
        round: 2,
        disputeType,
        status: 'draft',
      }]));

    const response = await POST(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1/quick-redispute', { method: 'POST' }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      message: 'Escalation dispute created',
      dispute: {
        id: 'draft-1',
        round: 2,
        dispute_type: disputeType,
        status: 'draft',
      },
      generation_source: 'ai',
      generation_failure_reason: null,
    });
    expect(generateUniqueDisputeLetterMock).toHaveBeenCalledWith(expect.objectContaining({
      round: 2,
      targetRecipient: 'bureau',
      disputeType,
      clientData: { fullName: 'Test Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207' },
    }));
    expect(persistGeneratedDisputeDraftMock).toHaveBeenCalledWith(expect.objectContaining({
      round: 2,
      priorDisputeId: 'dispute-1',
      generatedByAi: true,
      policyDecision: expect.objectContaining({
        approved: true,
        reasonCodes: expect.arrayContaining([reasonCode]),
        claimRisk: 'ordinary',
      }),
    }));
  });


  it('refuses a next-cycle draft while the prior dispute packet awaits client confirmation', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/[id]/quick-redispute/route');
    dbMock.select
      .mockReturnValueOnce(selectResult([{
        id: 'dispute-1',
        clientId: 'client-1',
        negativeItemId: 'item-1',
        bureau: 'experian',
        round: 1,
        outcome: 'no_response',
        responseDeadline: new Date('2026-02-01T00:00:00.000Z'),
        responseReceivedAt: null,
        responseDocumentUrl: null,
      }]))
      .mockReturnValueOnce(selectResult([]))
      .mockReturnValueOnce(selectResult([{ id: 'client-1', firstName: 'Test', lastName: 'Client' }]))
      .mockReturnValueOnce(queryChain([{
        id: 'item-1',
        creditorName: 'Fixture Bank',
        originalCreditor: null,
        creditAccountId: null,
        itemType: 'collection',
        amount: null,
        dateReported: null,
      }]))
      // loadEffectiveNegativeItems: no live corrections
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{
            claimType: 'identity_theft',
            confirmations: JSON.stringify([{ key: 'client_authorized_review', confirmed: true }]),
          }]),
        }),
      });

    const response = await POST(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1/quick-redispute', { method: 'POST' }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'High-risk evidence packet is awaiting client confirmation',
    });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
  });

  it('refuses a next-round draft for an item staff marked not disputing', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/[id]/quick-redispute/route');
    dbMock.select
      .mockReturnValueOnce(selectResult([{
        id: 'dispute-1', clientId: 'client-1', negativeItemId: 'item-1', bureau: 'experian', round: 1, outcome: 'no_response',
        responseDeadline: new Date('2026-02-01T00:00:00.000Z'), responseReceivedAt: null, responseDocumentUrl: null,
      }]))
      .mockReturnValueOnce(selectResult([]))
      .mockReturnValueOnce(selectResult([{ id: 'client-1', firstName: 'Test', lastName: 'Client' }]))
      .mockReturnValueOnce(queryChain([{ id: 'item-1', creditorName: 'Fixture Bank', originalCreditor: null, creditAccountId: null, itemType: 'collection', amount: null, dateReported: null, disposition: 'not_disputing' }]))
      .mockReturnValueOnce(queryChain([]));

    const response = await POST(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1/quick-redispute', { method: 'POST' }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'NOT_DISPUTABLE' });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
  });

  it('rejects verified drafts without recorded response evidence', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/[id]/quick-redispute/route');
    dbMock.select.mockReturnValue(selectResult([{
      id: 'dispute-1',
      outcome: 'verified',
      responseDeadline: new Date('2026-02-01T00:00:00.000Z'),
      responseReceivedAt: null,
      responseDocumentUrl: null,
    }]));

    const response = await POST(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1/quick-redispute', { method: 'POST' }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'Verified escalation requires a completed response review with evidence',
    });
  });
});
