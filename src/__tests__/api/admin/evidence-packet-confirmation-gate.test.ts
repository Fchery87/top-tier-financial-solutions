vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { gateRecordsFor } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  update: vi.fn(),
  transaction: vi.fn(),
}));

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const generateUniqueDisputeLetterMock = vi.hoisted(() => vi.fn());
const requireLatestApprovedReportForClientMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/letter-findings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-findings')>()),
  loadLetterFindings: async () => [],
}));
vi.mock('@/db/client', () => ({
  db: dbMock,
}));
// The engagement lock + first-package event and the gate sync are covered in their own tests.
vi.mock('@/lib/disputes/first-dispute-package', () => ({ recordFirstDisputePackage: vi.fn(async () => ({ kind: 'created', event: { id: 'event-1' } })) }));
vi.mock('@/lib/compliance-gate-sync', () => ({
  syncComplianceGateStatus: vi.fn(async () => ({ records: gateRecordsFor(), inCancellationWindow: false })),
}));

vi.mock('@/lib/admin-session', () => ({
  requireCapability: requireCapabilityMock,
}));

vi.mock('@/lib/ai-letter-generator', () => ({
  DISPUTE_REASON_CODES: [],
  generateUniqueDisputeLetter: generateUniqueDisputeLetterMock,
  generateMultiItemDisputeLetter: vi.fn(),
}));

vi.mock('@/lib/parser-review-gate', () => ({
  requireLatestApprovedReportForClient: requireLatestApprovedReportForClientMock,
}));

vi.mock('@/lib/letter-generation-library', () => ({
  selectLibraryForGeneration: vi.fn(),
}));

vi.mock('@/lib/dispute-draft-generator', () => ({
  persistGeneratedDisputeDraft: vi.fn(),
  DisputeEngagementRefusedError: class extends Error { constructor(readonly response: Response) { super('refused'); } },
}));

function rows(result: unknown[]) {
  const where = vi.fn().mockImplementation(() => {
    const query = Promise.resolve(result) as Promise<unknown[]> & { limit: ReturnType<typeof vi.fn> };
    query.limit = vi.fn().mockResolvedValue(result);
    return query;
  });
  return { from: vi.fn().mockReturnValue({ where }) };
}

const approvedRequest = {
  clientId: 'client-1',
  disputeId: 'dispute-1',
  bureau: 'experian',
  reasonCodes: ['verification_required'],
  evidenceDocumentIds: [],
};

describe('high-risk confirmation gates', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 'staff@example.com', role: 'staff' });
    requireLatestApprovedReportForClientMock.mockResolvedValue({ allowed: true });
  });

  it('refuses letter generation while a packet is awaiting client confirmation', async () => {
    dbMock.select.mockReturnValueOnce(rows([{
      claimType: 'identity_theft',
      documentIds: JSON.stringify(['doc-1']),
      confirmations: JSON.stringify([{ key: 'client_authorized_review', confirmed: true }]),
    }]));

    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/generate-letter', {
      method: 'POST',
      body: JSON.stringify(approvedRequest),
    }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'High-risk evidence packet is awaiting client confirmation',
    });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
  });

  it('does not treat an empty packet list as awaiting confirmation', async () => {
    dbMock.select.mockReturnValueOnce(rows([]));
    requireLatestApprovedReportForClientMock.mockResolvedValue({
      allowed: false,
      reason: 'The latest credit report must be approved before letter generation.',
    });

    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/generate-letter', {
      method: 'POST',
      body: JSON.stringify(approvedRequest),
    }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'The latest credit report must be approved before letter generation.',
    });
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
  });

  it('refuses marking a dispute sent while a packet is awaiting client confirmation', async () => {
    dbMock.select
      .mockReturnValueOnce(rows([{
        id: 'dispute-1',
        clientId: 'client-1',
        serviceEngagementId: 'eng-1',
        negativeItemId: null,
        sentAt: null,
        escalationHistory: null,
      }]))
      .mockReturnValueOnce(rows([{
        claimType: 'fraud',
        documentIds: JSON.stringify(['doc-1']),
        confirmations: JSON.stringify([]),
      }]));

    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    const response = await PUT(new NextRequest('http://localhost/api/workspace/disputes/dispute-1', {
      method: 'PUT',
      body: JSON.stringify({
        status: 'sent',
        sentAt: '2026-02-01T00:00:00.000Z',
        submissionMethod: 'certified_mail',
        submissionRecipient: 'experian',
      }),
    }), { params: Promise.resolve({ id: 'dispute-1' }) });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'High-risk evidence packet is awaiting client confirmation',
    });
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it('does not block sent status when the dispute has no awaiting packet', async () => {
    dbMock.select
      .mockReturnValueOnce(rows([{
        id: 'dispute-1',
        clientId: 'client-1',
        serviceEngagementId: 'eng-1',
        negativeItemId: null,
        sentAt: null,
        escalationHistory: null,
      }]))
      .mockReturnValueOnce(rows([{ status: 'active', clientId: 'client-1', serviceType: 'credit_restoration' }]))
      .mockReturnValueOnce(rows([]));

    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    const response = await PUT(new NextRequest('http://localhost/api/workspace/disputes/dispute-1', {
      method: 'PUT',
      body: JSON.stringify({ status: 'sent' }),
    }), { params: Promise.resolve({ id: 'dispute-1' }) });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'Submission tracking is required before marking a dispute submitted',
    });
  });
});
