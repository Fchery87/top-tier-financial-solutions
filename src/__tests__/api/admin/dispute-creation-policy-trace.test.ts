vi.mock('@/lib/disputes/bureau-letter-facts', () => import('@/__tests__/fixtures/bureau-letter-no-history'));
vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  transaction: vi.fn(),
}));

const txMock = vi.hoisted(() => ({
  insert: vi.fn(),
  select: vi.fn(),
  update: vi.fn(),
}));

const adminSessionMock = vi.hoisted(() => vi.fn());
const generateUniqueDisputeLetterMock = vi.hoisted(() => vi.fn());
const requireLatestApprovedReportForClientMock = vi.hoisted(() => vi.fn());
const selectLibraryForGenerationMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({
  db: dbMock,
}));

vi.mock('@/lib/parser-review-gate', () => ({
  requireLatestApprovedReportForClient: requireLatestApprovedReportForClientMock,
}));

vi.mock('@/lib/admin-session', () => ({
  requireCapability: adminSessionMock,
}));

vi.mock('@/lib/ai-letter-generator', () => ({
  generateUniqueDisputeLetter: generateUniqueDisputeLetterMock,
}));

vi.mock('@/lib/letter-generation-library', () => ({
  selectLibraryForGeneration: selectLibraryForGenerationMock,
}));

vi.mock('@/lib/rate-limit-middleware', () => ({
  rateLimited: () => (handler: unknown) => handler,
}));

vi.mock('@/lib/rate-limit', () => ({
  sensitiveLimiter: {},
}));

vi.mock('@/lib/db-encryption', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db-encryption')>()),
  DECRYPTION_FAILED: '[decryption-failed]',
  encryptCreditorName: (value: string | null | undefined) => value || null,
  readableCreditorName: (value: string | null | undefined) => value || null,
  decryptDisputeData: (data: unknown) => data,
  decryptClientData: (data: unknown) => data,
}));

const CLIENT_IDENTITY_ROW = { firstName: 'Jane', lastName: 'Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zipCode: '12207', dateOfBirth: null, ssnLast4: null };

// The Effective account number lookup is covered with real corrections in letter-routes-effective-items.test.ts.
vi.mock('@/lib/disputes/effective-account-number', () => ({
  loadEffectiveAccountNumbers: async () => new Map<string, string | null>(),
  loadEffectiveAccountNumber: async () => null,
}));

describe('POST /api/workspace/disputes policy traceability', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    adminSessionMock.mockResolvedValue({ id: 'admin-1', email: 'admin@example.com', role: 'super_admin' });
    generateUniqueDisputeLetterMock.mockResolvedValue({ letter: 'Generated approved dispute letter', source: 'ai' });
    requireLatestApprovedReportForClientMock.mockResolvedValue({
      allowed: true,
      reportId: 'report-1',
      parseStatus: 'completed',
      parserReviewStatus: 'approved',
    });
    selectLibraryForGenerationMock.mockResolvedValue({ chosen: null, score: 0, rationale: [], runnersUp: [] });
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof txMock) => Promise<unknown>) => callback(txMock));
  });

  it('refuses a draft that names a credit audit engagement (409 ENGAGEMENT_WRONG_SERVICE) before persisting', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/route');
    dbMock.select
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'client-1', firstName: 'Jane', lastName: 'Client' }]) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([CLIENT_IDENTITY_ROW]) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ clientId: 'client-1', serviceType: 'credit_audit' }]) }) }) });
    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'client-1', bureau: 'experian', disputeReason: 'verification_required', reasonCodes: ['verification_required'], serviceEngagementId: 'eng-audit' }),
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'ENGAGEMENT_WRONG_SERVICE' });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('persists the server-decided policy with generated letter content', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/route');
    const insertedValues: Record<string, unknown>[] = [];
    const createdDispute = {
      id: 'dispute-1',
      clientId: 'client-1',
      negativeItemId: null,
      bureau: 'experian',
      disputeReason: 'verification_required',
      disputeType: 'standard',
      status: 'draft',
      round: 1,
      letterContent: 'Generated approved dispute letter',
      trackingNumber: null,
      sentAt: null,
      responseDeadline: null,
      reasonCodes: JSON.stringify(['verification_required']),
      policyDecision: JSON.stringify({
        approved: true,
        reasonCodes: ['verification_required'],
        requiredEvidence: ['identity_document', 'proof_of_address'],
        claimRisk: 'ordinary',
        targetRecipient: 'bureau',
        violations: [],
      }),
      analysisConfidence: null,
      autoSelected: false,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    };

    dbMock.select
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'client-1', firstName: 'Jane', lastName: 'Client' }]) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([CLIENT_IDENTITY_ROW]) }) }) })
      // The default-engagement lookup (runs before the transaction): no active restoration engagement.
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([createdDispute]) }) }) });
    txMock.insert.mockReturnValue({ values: vi.fn((values) => { insertedValues.push(values); return Promise.resolve(); }) });
    dbMock.update.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })) });

    const policyDecision = {
      approved: true,
      reasonCodes: ['verification_required'],
      requiredEvidence: ['identity_document', 'proof_of_address'],
      claimRisk: 'ordinary',
      targetRecipient: 'bureau',
      violations: [],
    };

    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes', {
      method: 'POST',
      body: JSON.stringify({
        clientId: 'client-1',
        bureau: 'experian',
        disputeReason: 'verification_required',
        reasonCodes: ['verification_required'],
      }),
    }));
    const body = await response.json();

    const { decrypt } = await import('@/lib/encryption');
    expect(response.status).toBe(201);
    expect(insertedValues[0]).toMatchObject({
      reasonCodes: JSON.stringify(['verification_required']),
      policyDecision: JSON.stringify(policyDecision),
    });
    expect(String(insertedValues[0]?.letterContent)).not.toContain('Generated approved dispute letter');
    expect(decrypt(String(insertedValues[0]?.letterContent))).toBe('Generated approved dispute letter');
    expect(insertedValues[1]).toMatchObject({
      disputeId: insertedValues[0]?.id,
      revision: 1,
      source: 'generated',
    });
    expect(body).toMatchObject({
      id: 'dispute-1',
      policy_decision: policyDecision,
      letter_content: 'Generated approved dispute letter',
    });
  }, 30000);

  it('fails closed before generating a letter when no reason code is chosen', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/route');

    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes', {
      method: 'POST',
      body: JSON.stringify({
        clientId: 'client-1',
        bureau: 'experian',
        disputeReason: 'This account is wrong',
      }),
    }));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'At least one reason code is required' });
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
  }, 30000);

  it.each([
    ['status sent', { status: 'sent' }],
    ['status submitted', { status: 'submitted' }],
    ['a sentAt date', { sentAt: '2026-01-01T00:00:00.000Z' }],
  ])('rejects creating a dispute with %s (400): sending goes through the submission gate', async (_label, extra) => {
    const { POST } = await import('@/app/api/workspace/disputes/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'client-1', bureau: 'experian', disputeReason: 'verification_required', reasonCodes: ['verification_required'], serviceEngagementId: 'eng-1', ...extra }),
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('cannot be created as sent') });
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(generateUniqueDisputeLetterMock).not.toHaveBeenCalled();
  });

  describe('a draft that names an explicit engagement', () => {
    const one = (row: unknown) => ({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(row ? [row] : []) }) }) });
    const draftRequest = () => new NextRequest('http://localhost/api/workspace/disputes', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'client-1', bureau: 'experian', disputeReason: 'verification_required', reasonCodes: ['verification_required'], serviceEngagementId: 'eng-x' }),
    });

    it('refuses a missing engagement with 409 ENGAGEMENT_NOT_ACTIVE instead of binding it', async () => {
      const { POST } = await import('@/app/api/workspace/disputes/route');
      dbMock.select
        .mockReturnValueOnce(one({ id: 'client-1', firstName: 'Jane', lastName: 'Client' }))
        .mockReturnValueOnce(one(CLIENT_IDENTITY_ROW))
        .mockReturnValueOnce(one(null));
      const response = await POST(draftRequest());
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
      expect(dbMock.transaction).not.toHaveBeenCalled();
    });

    it("refuses another client's engagement with 404 instead of binding it", async () => {
      const { POST } = await import('@/app/api/workspace/disputes/route');
      dbMock.select
        .mockReturnValueOnce(one({ id: 'client-1', firstName: 'Jane', lastName: 'Client' }))
        .mockReturnValueOnce(one(CLIENT_IDENTITY_ROW))
        .mockReturnValueOnce(one({ clientId: 'client-2', serviceType: 'credit_restoration' }));
      const response = await POST(draftRequest());
      expect(response.status).toBe(404);
      expect(dbMock.transaction).not.toHaveBeenCalled();
    });
  });
});
