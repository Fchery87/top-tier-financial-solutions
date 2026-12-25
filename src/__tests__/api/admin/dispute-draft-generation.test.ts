vi.mock('@/lib/disputes/bureau-letter-facts', () => import('@/__tests__/fixtures/bureau-letter-no-history'));
import { decrypt, isCiphertextValue } from '@/lib/encryption';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  transaction: vi.fn(),
}));

const txMock = vi.hoisted(() => ({
  insert: vi.fn(),
  select: vi.fn(),
}));

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const generateUniqueDisputeLetterMock = vi.hoisted(() => vi.fn());
const selectLibraryForGenerationMock = vi.hoisted(() => vi.fn());
const requireLatestApprovedReportForClientMock = vi.hoisted(() => vi.fn());
const decideEscalationMock = vi.hoisted(() => vi.fn());
const loadDisputeChainMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/letter-findings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-findings')>()),
  loadLetterFindings: async () => [],
}));
vi.mock('@/db/client', () => ({ db: dbMock }));
// The analysis of the items is tested in letter-routes-effective-items; these tests control the findings directly.
vi.mock('@/lib/disputes/item-analysis', () => ({ analyzeItemsForBureau: async () => [] }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/ai-letter-generator', () => ({
  generateUniqueDisputeLetter: generateUniqueDisputeLetterMock,
  generateMultiItemDisputeLetter: vi.fn(),
  DISPUTE_REASON_CODES: [],
}));
vi.mock('@/lib/letter-generation-library', () => ({ selectLibraryForGeneration: selectLibraryForGenerationMock }));
vi.mock('@/lib/parser-review-gate', () => ({ requireLatestApprovedReportForClient: requireLatestApprovedReportForClientMock }));
vi.mock('@/lib/dispute-escalation-decision', () => ({ decideEscalation: decideEscalationMock, loadDisputeChain: loadDisputeChainMock }));

// These suites stub the database with a fixed client row, so the item-ownership check is stubbed too:
// every item the request names is treated as this client's own. Ownership itself is covered in
// letter-routes-effective-items.test.ts.
vi.mock('@/lib/report-view/effective-items', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/report-view/effective-items')>()),
  loadClientNegativeItems: async (_clientId: string, ids: string[]) => new Map(ids.map((id) => [id, { id }])),
}));

// The Effective account number lookup is covered with real corrections in letter-routes-effective-items.test.ts.
vi.mock('@/lib/disputes/effective-account-number', () => ({
  loadEffectiveAccountNumbers: async () => new Map<string, string | null>(),
  loadEffectiveAccountNumber: async () => null,
}));

describe('POST /api/workspace/disputes/drafts/generate', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'admin-1', email: 'admin@example.com', role: 'super_admin' });
    requireLatestApprovedReportForClientMock.mockResolvedValue({ allowed: true });
    loadDisputeChainMock.mockResolvedValue([]);
    selectLibraryForGenerationMock.mockResolvedValue({
      chosen: { id: 'library-1', name: 'Verification strategy' },
      score: 8,
      rationale: ['matches bureau and reason'],
      runnersUp: [{ id: 'library-2', score: 6 }],
    });
    generateUniqueDisputeLetterMock.mockResolvedValue({ letter: 'Generated draft letter', source: 'ai' });
    dbMock.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: 'client-1', firstName: 'Jane', lastName: 'Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zipCode: '12207' }]),
        // Awaited without limit(): the not-disputing check, which finds nothing here.
          then: (resolve: (rows: unknown[]) => unknown) => resolve([]),
        }),
      }),
    });
    txMock.insert.mockImplementation(() => ({ values: vi.fn().mockResolvedValue(undefined) }));
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof txMock) => Promise<unknown>) => callback(txMock));
  });

  it('returns a persisted dispute ID, revision one, and durable library attribution', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/drafts/generate/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/drafts/generate', {
      method: 'POST',
      body: JSON.stringify({
        clientId: 'client-1',
        bureau: 'experian',
        disputeItems: [{
          id: 'item-1',
          kind: 'tradeline',
          creditorName: 'Example Bank',
          accountNumber: '123456789',
          itemType: 'collection',
        }],
        reasonCodes: ['verification_required'],
        generationMethod: 'ai',
      }),
    }));

    const body = await response.json();
    const disputeValues = txMock.insert.mock.results[0]?.value.values.mock.calls[0]?.[0];
    const revisionValues = txMock.insert.mock.results[1]?.value.values.mock.calls[0]?.[0];

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      dispute_id: expect.any(String),
      revision: 1,
      letter_content: 'Generated draft letter',
      library_selection: { chosen: { id: 'library-1' } },
    });
    expect(disputeValues).toMatchObject({
      letterTemplateId: 'library-1',
      status: 'draft',
    });
    expect(revisionValues).toMatchObject({
      disputeId: body.dispute_id,
      revision: 1,
      source: 'generated',
      generationMetadata: expect.stringContaining('library-1'),
    });
  });

  it('persists a template fallback as not AI-generated and reports the source', async () => {
    generateUniqueDisputeLetterMock.mockResolvedValue({
      letter: 'Template fallback letter',
      source: 'template_fallback',
      failureReason: 'truncated',
    });
    const { POST } = await import('@/app/api/workspace/disputes/drafts/generate/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/drafts/generate', {
      method: 'POST',
      body: JSON.stringify({
        clientId: 'client-1',
        bureau: 'experian',
        disputeItems: [{ id: 'item-1', kind: 'tradeline', creditorName: 'Example Bank', itemType: 'collection' }],
        reasonCodes: ['verification_required'],
      }),
    }));

    const body = await response.json();
    const disputeValues = txMock.insert.mock.results[0]?.value.values.mock.calls[0]?.[0];

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      letter_content: 'Template fallback letter',
      generation_source: 'template_fallback',
      generation_failure_reason: 'truncated',
    });
    expect(disputeValues).toMatchObject({ generatedByAi: false });
    expect(isCiphertextValue(disputeValues.letterContent)).toBe(true);
    expect(decrypt(disputeValues.letterContent)).toBe('Template fallback letter');
  });

  it('blocks CFPB generation when the predecessor ID is missing', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/drafts/generate/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/drafts/generate', {
      method: 'POST',
      body: JSON.stringify({
        clientId: 'client-1',
        bureau: 'experian',
        targetRecipient: 'cfpb',
        disputeItems: [{ id: 'item-1', kind: 'tradeline' }],
        reasonCodes: ['verification_required'],
      }),
    }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ reason: 'missing_cra_dispute' });
    expect(loadDisputeChainMock).not.toHaveBeenCalled();
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
  });

  it('defers CFPB generation when the predecessor is still ineligible', async () => {
    loadDisputeChainMock.mockResolvedValue([{ id: 'cra-1', clientId: 'client-1', negativeItemId: 'item-1', targetRecipient: 'bureau', sentAt: new Date('2026-07-20T00:00:00.000Z') }]);
    decideEscalationMock.mockReturnValue({
      kind: 'blocked',
      message: 'CFPB escalation is deferred until 2026-09-03T00:00:00.000Z.',
      eligibility: { eligible: false, reason: 'still_pending', eligibleAt: new Date('2026-09-03T00:00:00.000Z') },
    });
    const { POST } = await import('@/app/api/workspace/disputes/drafts/generate/route');

    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/drafts/generate', {
      method: 'POST',
      body: JSON.stringify({
        clientId: 'client-1',
        bureau: 'experian',
        targetRecipient: 'cfpb',
        priorDisputeId: 'cra-1',
        disputeItems: [{ id: 'item-1', kind: 'tradeline' }],
        reasonCodes: ['verification_required'],
      }),
    }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ reason: 'still_pending', eligible_at: '2026-09-03T00:00:00.000Z' });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
  });

  it('rejects a legacy multi-item CFPB request before generation', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/drafts/generate/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/drafts/generate', {
      method: 'POST',
      body: JSON.stringify({
        clientId: 'client-1',
        bureau: 'experian',
        targetRecipient: 'cfpb',
        negativeItemIds: ['item-1', 'item-2'],
        priorDisputeId: 'cra-1',
        reasonCodes: ['verification_required'],
      }),
    }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'CFPB generation requires exactly one item per eligible CRA predecessor' });
    expect(loadDisputeChainMock).not.toHaveBeenCalled();
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
  });

  it('rejects a CFPB request when the CRA predecessor has no item attribution', async () => {
    loadDisputeChainMock.mockResolvedValue([{ id: 'cra-1', clientId: 'client-1', negativeItemId: null, targetRecipient: 'bureau', sentAt: new Date('2026-06-01T00:00:00.000Z') }]);
    decideEscalationMock.mockReturnValue({
      kind: 'ready',
      plan: { targetRecipient: 'cfpb' },
      eligibility: { eligible: true, reason: 'eligible', eligibleAt: null },
    });
    const { POST } = await import('@/app/api/workspace/disputes/drafts/generate/route');

    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/drafts/generate', {
      method: 'POST',
      body: JSON.stringify({
        clientId: 'client-1',
        bureau: 'experian',
        targetRecipient: 'cfpb',
        priorDisputeId: 'cra-1',
        disputeItems: [{ id: 'item-1', kind: 'tradeline' }],
        reasonCodes: ['verification_required'],
      }),
    }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: 'The prior CRA dispute does not match the selected item' });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
  });
});
