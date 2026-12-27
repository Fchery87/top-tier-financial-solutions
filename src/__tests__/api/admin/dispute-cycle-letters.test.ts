import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { gateRecordsFor, queryChain } from '@/__tests__/fixtures/compliance-gate';
import { staffUser } from '@/__tests__/fixtures/capability';
import { clients, disputes, itemCorrections, negativeItems, serviceEngagements } from '@/db/schema';

// Wizard prefill (Phase 4, Task 10): letters generated from a round list carry its cycle id,
// move the cycle draft -> ready, and sending the last one moves it to sent.

const rowsByTable = vi.hoisted(() => new Map<unknown, unknown[]>());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), delete: vi.fn(), transaction: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const generateUniqueDisputeLetterMock = vi.hoisted(() => vi.fn());
const generateMultiItemDisputeLetterMock = vi.hoisted(() => vi.fn());
const persistGeneratedDisputeDraftMock = vi.hoisted(() => vi.fn());
const decideHighRiskClaimsMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => ({ loadDisputeCycle: vi.fn(), moveCycleToReady: vi.fn(), moveCycleToSentIfComplete: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
// The engagement lock + first-package event and the gate sync are covered in their own tests.
vi.mock('@/lib/disputes/history-lock', () => ({ lockClientDisputeHistory: vi.fn() }));
vi.mock('@/lib/disputes/first-dispute-package', () => ({ recordFirstDisputePackage: vi.fn(async () => ({ kind: 'created', event: { id: 'event-1' } })) }));
vi.mock('@/lib/compliance-gate-sync', () => ({
  syncComplianceGateStatus: vi.fn(async () => ({ records: gateRecordsFor(), inCancellationWindow: false })),
}));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/next-round-store', () => storeMock);
vi.mock('@/lib/db-encryption', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db-encryption')>();
  const same = (data: unknown) => data;
  return { ...actual, DECRYPTION_FAILED: '[decryption-failed]', decryptNegativeItemData: same, decryptCreditAccountData: same, decryptClientData: same, decryptDisputeData: same };
});
vi.mock('@/lib/letter-findings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-findings')>()),
  loadLetterFindings: async () => [],
}));
vi.mock('@/lib/high-risk-claim-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/high-risk-claim-gate')>()),
  decideHighRiskClaims: decideHighRiskClaimsMock,
}));
vi.mock('@/lib/parser-review-gate', () => ({ requireLatestApprovedReportForClient: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/letter-consumer-identity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-consumer-identity')>()),
  tryLoadLetterConsumerIdentity: vi.fn(async () => ({ ok: true, identity: { fullName: 'Jane Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207' } })),
}));
vi.mock('@/lib/letter-generation-library', () => ({ selectLibraryForGeneration: vi.fn(async () => ({ chosen: null, score: 0, rationale: [], runnersUp: [] })) }));
vi.mock('@/lib/ai-letter-generator', () => ({
  DISPUTE_REASON_CODES: [],
  analyzeNegativeItems: () => [],
  generateUniqueDisputeLetter: generateUniqueDisputeLetterMock,
  generateMultiItemDisputeLetter: generateMultiItemDisputeLetterMock,
}));
vi.mock('@/lib/dispute-draft-generator', () => ({
  persistGeneratedDisputeDraft: persistGeneratedDisputeDraftMock,
  DisputeEngagementRefusedError: class extends Error { constructor(readonly response: Response) { super('refused'); } },
}));
vi.mock('@/lib/email-service', () => ({ triggerAutomation: vi.fn() }));
vi.mock('@/lib/dispute-evidence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dispute-evidence')>()),
  findAwaitingClientConfirmation: vi.fn(async () => false),
}));

const APPROVED = {
  kind: 'approved',
  policyDecision: { approved: true, reasonCodes: ['verification_required'], requiredEvidence: [], claimRisk: 'ordinary', targetRecipient: 'bureau', violations: [] },
  evidencePacketIds: [],
};

const item = (o: Record<string, unknown> = {}) => ({
  id: 'item-1', clientId: 'client-1', creditReportId: 'r1', creditAccountId: null, creditorName: 'Midland', originalCreditor: null,
  itemType: 'collection', amount: 1200, dateReported: null, riskSeverity: 'medium', disposition: 'disputable',
  onTransunion: true, onExperian: true, onEquifax: false, ...o,
});
const entry = (negativeItemId: string, bureaus: string[]) => ({
  negativeItemId, bureaus, reasonCode: 'verification_required', reasonText: 'Please verify', evidenceDocumentIds: [], addedById: 'u0', addedAt: '2026-12-01T00:00:00.000Z',
});
const cycle = (o: Record<string, unknown> = {}) => ({
  id: 'cycle-1', clientId: 'client-1', serviceEngagementId: 'e1', cycleNumber: 2, status: 'draft',
  selection: [entry('item-1', ['experian'])],
  client: { id: 'client-1', first_name: 'Jane', last_name: 'Client', email: null, phone: null, status: 'active' },
  ...o,
});

function arrange(itemRow: Record<string, unknown> = item()) {
  rowsByTable.clear();
  rowsByTable.set(clients, [{ id: 'client-1', userId: null, firstName: 'Jane', lastName: 'Client' }]);
  rowsByTable.set(negativeItems, [itemRow]);
  rowsByTable.set(itemCorrections, []);
  rowsByTable.set(serviceEngagements, [{ id: 'e1', clientId: 'client-1', status: 'active', serviceType: 'credit_restoration' }]);
}

const generateUrl = 'http://localhost/api/workspace/disputes/generate-letter';
const generateBody = (o: Record<string, unknown> = {}) => ({
  clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'], disputeCycleId: 'cycle-1',
  disputeItems: [{ id: 'item-1', kind: 'tradeline', creditorName: 'Midland', itemType: 'collection' }], ...o,
});
async function generate(body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
  const response = await POST(new NextRequest(generateUrl, { method: 'POST', body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  vi.resetAllMocks();
  requireCapabilityMock.mockResolvedValue(staffUser);
  dbMock.select.mockImplementation(() => ({ from: (table: unknown) => queryChain(rowsByTable.get(table) ?? []) }));
  dbMock.update.mockImplementation(() => queryChain(undefined));
  dbMock.insert.mockImplementation(() => queryChain(undefined));
  dbMock.delete.mockImplementation(() => queryChain([{ id: 'dispute-1' }]));
  // Deletes run in a transaction with their audit row; the fake transaction is the same fake db.
  dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  decideHighRiskClaimsMock.mockResolvedValue(APPROVED);
  generateUniqueDisputeLetterMock.mockResolvedValue({ letter: 'Generated letter', source: 'ai' });
  generateMultiItemDisputeLetterMock.mockResolvedValue({ letter: 'Combined letter', source: 'ai' });
  persistGeneratedDisputeDraftMock.mockResolvedValue({ disputeId: 'dispute-9', revision: 1 });
  storeMock.loadDisputeCycle.mockResolvedValue(cycle());
  storeMock.moveCycleToReady.mockResolvedValue(true);
  storeMock.moveCycleToSentIfComplete.mockResolvedValue(true);
  arrange();
});

describe('GET /api/workspace/dispute-cycles/[id]', () => {
  const ctx = { params: Promise.resolve({ id: 'cycle-1' }) };
  const request = () => new NextRequest('http://localhost/api/workspace/dispute-cycles/cycle-1');

  it('needs disputes:read', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { GET } = await import('@/app/api/workspace/dispute-cycles/[id]/route');
    expect((await GET(request(), ctx)).status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('disputes:read');
    expect(storeMock.loadDisputeCycle).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown cycle', async () => {
    storeMock.loadDisputeCycle.mockResolvedValue(null);
    const { GET } = await import('@/app/api/workspace/dispute-cycles/[id]/route');
    expect((await GET(request(), ctx)).status).toBe(404);
  });

  it('returns the cycle with its items for the wizard prefill', async () => {
    const { GET } = await import('@/app/api/workspace/dispute-cycles/[id]/route');
    const response = await GET(request(), ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: 'cycle-1', status: 'draft', clientId: 'client-1', cycleNumber: 2,
      client: { id: 'client-1', first_name: 'Jane', last_name: 'Client', email: null, phone: null, status: 'active' },
      items: [{ negativeItemId: 'item-1', bureaus: ['experian'], reasonCode: 'verification_required', reasonText: 'Please verify', evidenceDocumentIds: [] }],
    });
  });
});

describe('POST generate-letter with a dispute cycle', () => {
  it('stores the cycle on the dispute and moves the cycle to ready, audited by the actor', async () => {
    const result = await generate(generateBody());
    expect(result.status).toBe(200);
    expect(persistGeneratedDisputeDraftMock).toHaveBeenCalledWith(expect.objectContaining({ disputeCycleId: 'cycle-1' }));
    expect(storeMock.moveCycleToReady).toHaveBeenCalledWith({ cycleId: 'cycle-1', actorUserId: staffUser.id, now: expect.any(Date) });
    expect(storeMock.moveCycleToReady.mock.invocationCallOrder[0]).toBeGreaterThan(persistGeneratedDisputeDraftMock.mock.invocationCallOrder[0]);
  });

  it('stores the cycle on a combined letter too', async () => {
    const result = await generate(generateBody({ combineItems: true }));
    expect(result.status).toBe(200);
    expect(persistGeneratedDisputeDraftMock).toHaveBeenCalledWith(expect.objectContaining({ disputeCycleId: 'cycle-1' }));
    expect(storeMock.moveCycleToReady).toHaveBeenCalledTimes(1);
  });

  it('accepts a cycle that is already ready (the other bureau letters of the same round)', async () => {
    storeMock.loadDisputeCycle.mockResolvedValue(cycle({ status: 'ready' }));
    expect((await generate(generateBody())).status).toBe(200);
  });

  it.each(['sent', 'completed', 'cancelled'])('refuses a %s cycle with 409 DISPUTE_CYCLE_NOT_OPEN', async (status) => {
    storeMock.loadDisputeCycle.mockResolvedValue(cycle({ status }));
    const result = await generate(generateBody());
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'DISPUTE_CYCLE_NOT_OPEN' });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
  });

  it('refuses another client\'s cycle as not found', async () => {
    storeMock.loadDisputeCycle.mockResolvedValue(cycle({ clientId: 'client-2' }));
    const result = await generate(generateBody());
    expect(result.status).toBe(404);
    expect(result.body).toMatchObject({ code: 'DISPUTE_CYCLE_NOT_FOUND' });
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
  });

  it('refuses an unknown cycle as not found', async () => {
    storeMock.loadDisputeCycle.mockResolvedValue(null);
    expect((await generate(generateBody())).status).toBe(404);
  });

  it('rejects a disputeCycleId that is not a string', async () => {
    const result = await generate(generateBody({ disputeCycleId: 42 }));
    expect(result.status).toBe(400);
    expect(storeMock.loadDisputeCycle).not.toHaveBeenCalled();
  });

  it('refuses a round item whose bureau a later correction turned off, and says which', async () => {
    arrange(item({ onExperian: false }));
    const result = await generate(generateBody());
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'BUREAU_NOT_REPORTED', items: [{ negativeItemId: 'item-1', bureau: 'experian' }] });
    expect(result.body.error).toContain('Midland');
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
    expect(storeMock.moveCycleToReady).not.toHaveBeenCalled();
  });

  it('refuses a round item that belongs to another client as not found, before generating', async () => {
    arrange(item({ clientId: 'client-2' }));
    const result = await generate(generateBody());
    expect(result.status).toBe(404);
    expect(result.body).toEqual({ error: 'Negative item not found', code: 'NOT_FOUND' });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
    expect(storeMock.moveCycleToReady).not.toHaveBeenCalled();
  });

  it('refuses a round item for a bureau that is not in its round entry', async () => {
    storeMock.loadDisputeCycle.mockResolvedValue(cycle({ selection: [entry('item-1', ['transunion'])] }));
    const result = await generate(generateBody());
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'BUREAU_NOT_IN_ROUND' });
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
  });

  it('keeps the not-disputing refusal ahead of the cycle', async () => {
    arrange(item({ disposition: 'not_disputing' }));
    const result = await generate(generateBody());
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'NOT_DISPUTABLE' });
    expect(storeMock.moveCycleToReady).not.toHaveBeenCalled();
  });

  it('still runs the high-risk claim gate and does not move the cycle when it refuses', async () => {
    decideHighRiskClaimsMock.mockResolvedValue({ kind: 'confirmation_required', blockers: [{ itemId: 'item-1', itemKind: 'tradeline', claimType: 'not_mine', state: 'no_packet' }] });
    const result = await generate(generateBody({ reasonCodes: ['not_mine'] }));
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'HIGH_RISK_CONFIRMATION_REQUIRED' });
    expect(decideHighRiskClaimsMock).toHaveBeenCalled();
    expect(storeMock.moveCycleToReady).not.toHaveBeenCalled();
  });

  it('keeps the saved letter when the cycle move fails', async () => {
    storeMock.moveCycleToReady.mockRejectedValue(new Error('db down'));
    const result = await generate(generateBody());
    expect(result.status).toBe(200);
    expect(result.body.dispute_id).toBe('dispute-9');
  });

  it('a pure round request (every item in the round list) is lettered with the cycle', async () => {
    const result = await generate(generateBody({ combineItems: true }));
    expect(result.status).toBe(200);
    expect(persistGeneratedDisputeDraftMock.mock.calls[0][0].disputeCycleId).toBe('cycle-1');
  });

  it('refuses a cycle id on a request with no round item, before generating or persisting', async () => {
    arrange(item({ id: 'other-9' }));
    const result = await generate(generateBody({ disputeItems: [{ id: 'other-9', kind: 'tradeline', creditorName: 'Other', itemType: 'collection' }] }));
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'NOT_IN_ROUND' });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
    expect(generateMultiItemDisputeLetterMock).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
    expect(storeMock.moveCycleToReady).not.toHaveBeenCalled();
  });

  it('refuses a cycle id on a request with no items at all', async () => {
    const result = await generate(generateBody({ disputeItems: undefined }));
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'NOT_IN_ROUND' });
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a tradeline outside the round', { id: 'other-9', kind: 'tradeline', creditorName: 'Other', itemType: 'collection' }],
    ['a personal information item', { id: 'pi-1', kind: 'personal', value: 'Old address' }],
  ])('refuses a request that mixes round items with %s (the wizard sends those in their own letter)', async (_label, extra) => {
    // The outside tradeline is one of this client's own items, so only the round rule can refuse it.
    rowsByTable.set(negativeItems, [item(), item({ id: 'other-9' })]);
    const result = await generate(generateBody({
      combineItems: true,
      disputeItems: [{ id: 'item-1', kind: 'tradeline', creditorName: 'Midland', itemType: 'collection' }, extra],
    }));
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'MIXED_ROUND_REQUEST' });
    expect(generateMultiItemDisputeLetterMock).not.toHaveBeenCalled();
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
    expect(storeMock.moveCycleToReady).not.toHaveBeenCalled();
  });

  it('still checks the bureau of a round tradeline lettered together with a round inquiry', async () => {
    arrange(item({ onExperian: false }));
    storeMock.loadDisputeCycle.mockResolvedValue(cycle({ selection: [
      entry('item-1', ['experian']), { ...entry('iq-1', ['experian']), itemKind: 'inquiry', itemId: 'iq-1' },
    ] }));
    const result = await generate(generateBody({
      combineItems: true,
      disputeItems: [{ id: 'item-1', kind: 'tradeline', creditorName: 'Midland', itemType: 'collection' }, { id: 'iq-1', kind: 'inquiry', creditorName: 'Alpha', itemType: 'inquiry' }],
    }));
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'BUREAU_NOT_REPORTED' });
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
  });

  it('without a cycle, persists no cycle id and moves nothing', async () => {
    const result = await generate(generateBody({ disputeCycleId: undefined }));
    expect(result.status).toBe(200);
    expect(persistGeneratedDisputeDraftMock.mock.calls[0][0].disputeCycleId).toBeUndefined();
    expect(storeMock.loadDisputeCycle).not.toHaveBeenCalled();
    expect(storeMock.moveCycleToReady).not.toHaveBeenCalled();
  });
});

describe('PUT /api/workspace/disputes/[id] moves the cycle when a letter is sent', () => {
  const ctx = { params: Promise.resolve({ id: 'dispute-1' }) };
  const current = (o: Record<string, unknown> = {}) => ({
    id: 'dispute-1', clientId: 'client-1', serviceEngagementId: 'e1', negativeItemId: null, bureau: 'experian', round: 2, status: 'ready', sentAt: null,
    escalationHistory: null, escalationPath: 'bureau', responseReceivedAt: null, outcome: null, disputeCycleId: 'cycle-1', ...o,
  });
  const sentBody = { status: 'sent', sentAt: '2026-12-05T00:00:00.000Z', submissionMethod: 'certified_mail', submissionRecipient: 'Experian' };

  async function put(body: Record<string, unknown>) {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    return PUT(new NextRequest('http://localhost/api/workspace/disputes/dispute-1', { method: 'PUT', body: JSON.stringify(body) }), ctx);
  }

  it('asks the cycle to move to sent after the dispute is marked sent', async () => {
    rowsByTable.set(disputes, [current()]);
    const response = await put(sentBody);
    expect(response.status).toBe(200);
    expect(storeMock.moveCycleToSentIfComplete).toHaveBeenCalledWith({ cycleId: 'cycle-1', actorUserId: staffUser.id, now: expect.any(Date) });
    expect(storeMock.moveCycleToSentIfComplete.mock.invocationCallOrder[0]).toBeGreaterThan(dbMock.update.mock.invocationCallOrder[0]);
  });

  it('does nothing for a dispute outside any cycle', async () => {
    rowsByTable.set(disputes, [current({ disputeCycleId: null })]);
    expect((await put(sentBody)).status).toBe(200);
    expect(storeMock.moveCycleToSentIfComplete).not.toHaveBeenCalled();
  });

  it('does nothing when the update does not mark the dispute sent', async () => {
    rowsByTable.set(disputes, [current()]);
    expect((await put({ responseNotes: 'Called the bureau' })).status).toBe(200);
    expect(storeMock.moveCycleToSentIfComplete).not.toHaveBeenCalled();
  });

  it('keeps the sent update when the cycle move fails', async () => {
    rowsByTable.set(disputes, [current()]);
    storeMock.moveCycleToSentIfComplete.mockRejectedValue(new Error('db down'));
    expect((await put(sentBody)).status).toBe(200);
  });
});

describe('DELETE /api/workspace/disputes/[id] completes the cycle when the last unsent letter goes', () => {
  const ctx = { params: Promise.resolve({ id: 'dispute-1' }) };
  async function del() {
    const { DELETE } = await import('@/app/api/workspace/disputes/[id]/route');
    return DELETE(new NextRequest('http://localhost/api/workspace/disputes/dispute-1', { method: 'DELETE' }), ctx);
  }

  it('asks the cycle to move to sent after deleting a cycle dispute', async () => {
    rowsByTable.set(disputes, [{ id: 'dispute-1', clientId: 'client-1', disputeCycleId: 'cycle-1' }]);
    expect((await del()).status).toBe(200);
    expect(storeMock.moveCycleToSentIfComplete).toHaveBeenCalledWith({ cycleId: 'cycle-1', actorUserId: staffUser.id, now: expect.any(Date) });
    expect(storeMock.moveCycleToSentIfComplete.mock.invocationCallOrder[0]).toBeGreaterThan(dbMock.delete.mock.invocationCallOrder[0]);
  });

  it('does nothing for a dispute outside any cycle', async () => {
    rowsByTable.set(disputes, [{ id: 'dispute-1', clientId: 'client-1', disputeCycleId: null }]);
    expect((await del()).status).toBe(200);
    expect(storeMock.moveCycleToSentIfComplete).not.toHaveBeenCalled();
  });

  it('refuses with 409 when the dispute was sent after it was read', async () => {
    rowsByTable.set(disputes, [{ id: 'dispute-1', clientId: 'client-1', disputeCycleId: 'cycle-1' }]);
    dbMock.delete.mockImplementation(() => queryChain([]));
    expect((await del()).status).toBe(409);
    expect(storeMock.moveCycleToSentIfComplete).not.toHaveBeenCalled();
  });

  it('keeps the delete when the cycle move fails', async () => {
    rowsByTable.set(disputes, [{ id: 'dispute-1', clientId: 'client-1', disputeCycleId: 'cycle-1' }]);
    storeMock.moveCycleToSentIfComplete.mockRejectedValue(new Error('db down'));
    expect((await del()).status).toBe(200);
  });
});
