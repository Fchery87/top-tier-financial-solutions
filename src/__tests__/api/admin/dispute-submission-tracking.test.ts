vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { gateRecordsFor } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  update: vi.fn(),
  insert: vi.fn(),
  transaction: vi.fn(),
}));

const authMock = vi.hoisted(() => ({
  api: {
    getSession: vi.fn(),
  },
}));

const getUserRoleMock = vi.hoisted(() => vi.fn());
const findAwaitingClientConfirmationMock = vi.hoisted(() => vi.fn());
const recordFirstMock = vi.hoisted(() => vi.fn());
const gateMock = vi.hoisted(() => vi.fn());
const annualRows = vi.hoisted(() => ({ current: [] as unknown[], order: [] as string[] }));
const lockedRow = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

vi.mock('@/db/client', () => ({
  db: dbMock,
}));
// The engagement lock + first-package event inside the mark-sent transaction is covered in first-dispute-package.test.ts.
vi.mock('@/lib/disputes/history-lock', () => ({ lockClientDisputeHistory: vi.fn() }));
vi.mock('@/lib/disputes/first-dispute-package', () => ({ recordFirstDisputePackage: recordFirstMock }));
vi.mock('@/lib/compliance-gate-sync', () => ({ syncComplianceGateStatus: gateMock }));

vi.mock('@/lib/auth', () => ({
  auth: authMock,
}));

// The staff user under test has enrolled in MFA (required for team roles).
vi.mock('@/lib/mfa-status', () => ({ getTwoFactorEnabled: vi.fn(async () => true) }));
vi.mock('@/lib/admin-auth', () => ({
  getUserRole: getUserRoleMock,
}));

vi.mock('next/headers', () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

vi.mock('@/lib/email-service', () => ({
  triggerAutomation: vi.fn(),
}));

vi.mock('@/lib/dispute-evidence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dispute-evidence')>()),
  findAwaitingClientConfirmation: findAwaitingClientConfirmationMock,
}));

/** The report lookup and the report lock made inside the send transaction. */
function annualChain() {
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    for: (strength: string) => { annualRows.order.push(`report:${strength}`); return chain; },
    then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(annualRows.current).then(resolve),
  };
  return chain;
}

describe('PUT /api/workspace/disputes/[id] submission tracking', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // The locked re-read inside the write transaction is answered from `lockedRow`, so each test's read sequence is unchanged.
    lockedRow.current = { outcome: null, responseReceivedAt: null, sentAt: null, escalationHistory: null };
    dbMock.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback({
      ...dbMock,
      select: (fields?: Record<string, unknown>) => (fields && 'escalationHistory' in fields
        ? { from: () => ({ where: () => ({ limit: () => ({ for: async () => [lockedRow.current] }) }) }) }
        : fields && 'isAnnualDisclosure' in fields
          ? annualChain()
          : dbMock.select(fields)),
    }));
    authMock.api.getSession.mockResolvedValue({ user: { id: 'admin-1', email: 'admin@example.com' } });
    getUserRoleMock.mockResolvedValue('super_admin');
    findAwaitingClientConfirmationMock.mockResolvedValue(false);
    recordFirstMock.mockResolvedValue({ kind: 'created', event: { id: 'event-1' } });
    gateMock.mockResolvedValue({ records: gateRecordsFor(), inCancellationWindow: false });
  });

  it('blocks marking a dispute sent while a high-risk packet awaits client confirmation', async () => {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    findAwaitingClientConfirmationMock.mockResolvedValue(true);

    dbMock.select.mockReturnValue({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'dispute-1', clientId: 'client-1', serviceEngagementId: 'eng-1', status: 'active', serviceType: 'credit_restoration', negativeItemId: null, sentAt: null, escalationHistory: null }]) }) }) });

    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1', {
        method: 'PUT',
        body: JSON.stringify({ status: 'sent' }),
      }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'High-risk evidence packet is awaiting client confirmation' });
    expect(findAwaitingClientConfirmationMock).toHaveBeenCalledWith('dispute-1');
    expect(dbMock.update).not.toHaveBeenCalled();
  }, 30000);

  it.each([
    ["another client's active engagement", 'eng-b', [{ status: 'active', clientId: 'client-b', serviceType: 'credit_restoration' }], 'ENGAGEMENT_NOT_ACTIVE'],
  ])('refuses marking a dispute sent with %s', async (_label, engagementId, engagementRows, code) => {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    const rows = (result: unknown[]) => ({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(result) }) }) });
    dbMock.select.mockReturnValueOnce(rows([{ id: 'dispute-1', clientId: 'client-1', serviceEngagementId: engagementId, negativeItemId: null, sentAt: null, escalationHistory: null }]));
    if (engagementId) dbMock.select.mockReturnValueOnce(rows(engagementRows));

    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1', {
        method: 'PUT',
        body: JSON.stringify({ status: 'sent', submissionMethod: 'certified_mail', submissionRecipient: 'Equifax', submissionDate: '2026-12-14' }),
      }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code });
    expect(dbMock.update).not.toHaveBeenCalled();
  }, 30000);

  it.each(['closed', 'superseded'])('refuses marking a dispute sent when its engagement is %s', async (status) => {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    const rows = (result: unknown[]) => ({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(result) }) }) });
    dbMock.select
      .mockReturnValueOnce(rows([{ id: 'dispute-1', clientId: 'client-1', serviceEngagementId: 'eng-1', negativeItemId: null, sentAt: null, escalationHistory: null }]))
      .mockReturnValueOnce(rows([{ status, clientId: 'client-1' }]));

    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1', {
        method: 'PUT',
        body: JSON.stringify({ status: 'sent', submissionMethod: 'certified_mail', submissionRecipient: 'Equifax', submissionDate: '2026-12-14' }),
      }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
    expect(dbMock.update).not.toHaveBeenCalled();
  }, 30000);

  it("treats status 'submitted' like 'sent': inactive engagement and high-risk confirmation checks both apply", async () => {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    const rows = (result: unknown[]) => ({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(result) }) }) });
    const body = JSON.stringify({ status: 'submitted', submissionMethod: 'certified_mail', submissionRecipient: 'Equifax', submissionDate: '2026-12-14' });
    const call = () => PUT(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1', { method: 'PUT', body }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );

    dbMock.select
      .mockReturnValueOnce(rows([{ id: 'dispute-1', clientId: 'client-1', serviceEngagementId: 'eng-1', negativeItemId: null, sentAt: null, escalationHistory: null }]))
      .mockReturnValueOnce(rows([{ status: 'closed', clientId: 'client-1' }]));
    const inactive = await call();
    expect(inactive.status).toBe(409);
    expect(await inactive.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });

    findAwaitingClientConfirmationMock.mockResolvedValue(true);
    dbMock.select.mockReset();
    dbMock.select.mockReturnValue(rows([{ id: 'dispute-1', clientId: 'client-1', serviceEngagementId: 'eng-1', status: 'active', serviceType: 'credit_restoration', negativeItemId: null, sentAt: null, escalationHistory: null }]));
    const awaiting = await call();
    expect(awaiting.status).toBe(409);
    expect(await awaiting.json()).toEqual({ error: 'High-risk evidence packet is awaiting client confirmation' });
    expect(dbMock.update).not.toHaveBeenCalled();
  }, 30000);

  describe('a dispute created without an engagement (generated draft, quick re-dispute, escalation)', () => {
    const limitRows = (result: unknown[]) => ({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(result) }) }) });
    const listRows = (result: unknown[]) => ({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(result) }) });
    const draft = { id: 'dispute-1', clientId: 'client-1', serviceEngagementId: null, negativeItemId: null, bureau: 'experian', round: 1, sentAt: null, escalationHistory: null, escalationPath: 'bureau' };
    // The bulk mark-sent UI sends exactly this: a status and tracking, never an engagement.
    const bulkBody = JSON.stringify({ status: 'sent', submissionMethod: 'certified_mail', submissionRecipient: 'Experian', submissionDate: '2026-12-14' });
    const call = async () => {
      const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
      return PUT(
        new NextRequest('http://localhost/api/workspace/disputes/dispute-1', { method: 'PUT', body: bulkBody }),
        { params: Promise.resolve({ id: 'dispute-1' }) },
      );
    };

    it('binds the sole active engagement and marks the dispute sent in the same update (bulk shape)', async () => {
      const updateValues: Record<string, unknown>[] = [];
      dbMock.select
        .mockReturnValueOnce(limitRows([draft]))
        .mockReturnValueOnce(listRows([{ id: 'eng-9' }]))
        .mockReturnValueOnce(limitRows([{ status: 'active', clientId: 'client-1', serviceType: 'credit_restoration' }]))
        .mockReturnValueOnce(limitRows([{ ...draft, status: 'sent', serviceEngagementId: 'eng-9' }]));
      dbMock.update.mockReturnValue({ set: vi.fn((values) => { updateValues.push(values); return { where: vi.fn().mockResolvedValue(undefined) }; }) });
      dbMock.insert.mockReturnValue({ values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined), onConflictDoUpdate: vi.fn().mockResolvedValue(undefined) }) });

      const response = await call();

      expect(response.status).toBe(200);
      expect(updateValues[0]).toMatchObject({ status: 'sent', serviceEngagementId: 'eng-9' });
    }, 30000);

    it('refuses with ENGAGEMENT_NOT_ACTIVE when the client has no active engagement', async () => {
      dbMock.select.mockReturnValueOnce(limitRows([draft])).mockReturnValueOnce(listRows([]));
      const response = await call();
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
      expect(dbMock.update).not.toHaveBeenCalled();
    }, 30000);

    it('refuses with ENGAGEMENT_REQUIRED when the client has several active engagements', async () => {
      dbMock.select.mockReturnValueOnce(limitRows([draft])).mockReturnValueOnce(listRows([{ id: 'eng-1' }, { id: 'eng-2' }]));
      const response = await call();
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'ENGAGEMENT_REQUIRED' });
      expect(dbMock.update).not.toHaveBeenCalled();
    }, 30000);
  });

  it('blocks marking a dispute submitted without submission tracking', async () => {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');

    dbMock.select.mockReturnValue({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'dispute-1', clientId: 'client-1', serviceEngagementId: 'eng-1', status: 'active', serviceType: 'credit_restoration', negativeItemId: null, sentAt: null, escalationHistory: null }]) }) }) });

    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1', {
        method: 'PUT',
        body: JSON.stringify({ status: 'sent' }),
      }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'Submission tracking is required before marking a dispute submitted' });
    expect(dbMock.update).not.toHaveBeenCalled();
  }, 30000);

  it('records manual certified mail details when marking a dispute submitted', async () => {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    const updateValues: Record<string, unknown>[] = [];
    const updatedDispute = {
      id: 'dispute-1',
      clientId: 'client-1',
      negativeItemId: null,
      status: 'sent',
      outcome: null,
      responseNotes: null,
      trackingNumber: '9407 3000 0000 0000 0000 00',
      responseChannel: 'mail',
      scoreImpact: null,
      analysisConfidence: null,
      autoSelected: false,
      sentAt: new Date('2026-01-02T00:00:00.000Z'),
      responseDeadline: new Date('2026-02-01T00:00:00.000Z'),
      responseReceivedAt: null,
      updatedAt: new Date('2026-01-02T00:00:00.000Z'),
      submissionMethod: 'certified_mail',
      submissionRecipient: 'Experian',
      submissionProofDocumentUrl: 'portal-documents/user-1/certified-proof.pdf',
    };

    dbMock.select
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'dispute-1', clientId: 'client-1', negativeItemId: null, serviceEngagementId: 'eng-1', bureau: 'experian', round: 1, sentAt: null, escalationHistory: null, escalationPath: 'bureau' }]) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ status: 'active', clientId: 'client-1', serviceType: 'credit_restoration' }]) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([updatedDispute]) }) }) });
    dbMock.update.mockReturnValue({ set: vi.fn((values) => { updateValues.push(values); return { where: vi.fn().mockResolvedValue(undefined) }; }) });
    dbMock.insert.mockReturnValue({ values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined), onConflictDoUpdate: vi.fn().mockResolvedValue(undefined) }) });

    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1', {
        method: 'PUT',
        body: JSON.stringify({
          status: 'sent',
          sentAt: '2026-01-02T00:00:00.000Z',
          submissionMethod: 'certified_mail',
          submissionRecipient: 'Experian',
          submissionProofDocumentUrl: 'portal-documents/user-1/certified-proof.pdf',
          trackingNumber: '9407 3000 0000 0000 0000 00',
        }),
      }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(updateValues[0]).toMatchObject({
      status: 'sent',
      responseChannel: 'mail',
      submissionMethod: 'certified_mail',
      submissionRecipient: 'Experian',
      submissionProofDocumentUrl: 'portal-documents/user-1/certified-proof.pdf',
      trackingNumber: '9407 3000 0000 0000 0000 00',
    });
    expect(body.dispute).toMatchObject({
      status: 'sent',
      tracking_number: '9407 3000 0000 0000 0000 00',
      submission_method: 'certified_mail',
      submission_recipient: 'Experian',
      submission_proof_document_url: 'portal-documents/user-1/certified-proof.pdf',
    });
  }, 30000);
  describe('N1: dispute work needs an active credit restoration engagement', () => {
    const limitRows = (result: unknown[]) => ({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(result) }) }) });
    const listRows = (result: unknown[]) => ({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(result) }) });
    const draft = { id: 'dispute-1', clientId: 'client-1', serviceEngagementId: null, negativeItemId: null, bureau: 'experian', round: 1, sentAt: null, escalationHistory: null, escalationPath: 'bureau' };
    const body = JSON.stringify({ status: 'sent', submissionMethod: 'certified_mail', submissionRecipient: 'Experian', submissionDate: '2026-12-14' });
    const call = async () => {
      const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
      return PUT(new NextRequest('http://localhost/api/workspace/disputes/dispute-1', { method: 'PUT', body }), { params: Promise.resolve({ id: 'dispute-1' }) });
    };

    it('credit audit active, restoration closed: an unbound dispute is refused (409) and not bound or sent', async () => {
      // The restoration-only default lookup finds no active engagement (the audit is filtered out).
      dbMock.select.mockReturnValueOnce(limitRows([draft])).mockReturnValueOnce(listRows([]));
      const response = await call();
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(dbMock.transaction).not.toHaveBeenCalled();
    }, 30000);

    it('an explicit credit audit engagement is refused with ENGAGEMENT_WRONG_SERVICE', async () => {
      dbMock.select
        .mockReturnValueOnce(limitRows([{ ...draft, serviceEngagementId: 'eng-audit' }]))
        .mockReturnValueOnce(limitRows([{ status: 'active', clientId: 'client-1', serviceType: 'credit_audit' }]));
      const response = await call();
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'ENGAGEMENT_WRONG_SERVICE' });
      expect(dbMock.update).not.toHaveBeenCalled();
    }, 30000);

    it('an active restoration engagement binds and sends inside one transaction, after the engagement lock and first-package record', async () => {
      const order: string[] = [];
      recordFirstMock.mockImplementation(async () => { order.push('lock'); return { kind: 'created', event: { id: 'event-1' } }; });
      const updateValues: Record<string, unknown>[] = [];
      dbMock.select
        .mockReturnValueOnce(limitRows([draft]))
        .mockReturnValueOnce(listRows([{ id: 'eng-r' }]))
        .mockReturnValueOnce(limitRows([{ status: 'active', clientId: 'client-1', serviceType: 'credit_restoration' }]))
        .mockReturnValueOnce(limitRows([{ ...draft, status: 'sent', serviceEngagementId: 'eng-r' }]));
      dbMock.update.mockReturnValue({ set: vi.fn((values) => { order.push('update'); updateValues.push(values); return { where: vi.fn().mockResolvedValue(undefined) }; }) });
      dbMock.insert.mockReturnValue({ values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined), onConflictDoUpdate: vi.fn().mockResolvedValue(undefined) }) });
      const response = await call();
      expect(response.status).toBe(200);
      expect(updateValues[0]).toMatchObject({ status: 'sent', serviceEngagementId: 'eng-r' });
      expect(recordFirstMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ engagementId: 'eng-r', clientId: 'client-1', disputeId: 'dispute-1', requireRestoration: true }));
      expect(order.slice(0, 2)).toEqual(['lock', 'update']);
      expect(dbMock.transaction).toHaveBeenCalledTimes(1);
    }, 30000);

    it('a cancellation that commits between the check and the write is caught by the lock: 409 and no update', async () => {
      recordFirstMock.mockResolvedValue({ kind: 'refused', response: Response.json({ error: 'The service engagement is not active', code: 'ENGAGEMENT_NOT_ACTIVE' }, { status: 409 }) });
      dbMock.select
        .mockReturnValueOnce(limitRows([draft]))
        .mockReturnValueOnce(listRows([{ id: 'eng-r' }]))
        .mockReturnValueOnce(limitRows([{ status: 'active', clientId: 'client-1', serviceType: 'credit_restoration' }]));
      const response = await call();
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
      expect(dbMock.update).not.toHaveBeenCalled();
    }, 30000);
  });

  describe('CROA gates and the first dispute package', () => {
    const limitRows = (result: unknown[]) => ({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(result) }) }) });
    const dispute = { id: 'dispute-1', clientId: 'client-1', serviceEngagementId: 'eng-1', negativeItemId: null, bureau: 'experian', round: 1, sentAt: null, escalationHistory: null, escalationPath: 'bureau' };
    const body = JSON.stringify({ status: 'sent', sentAt: '2026-12-14T00:00:00.000Z', submissionMethod: 'certified_mail', submissionRecipient: 'Experian' });
    const call = async () => {
      const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
      return PUT(new NextRequest('http://localhost/api/workspace/disputes/dispute-1', { method: 'PUT', body }), { params: Promise.resolve({ id: 'dispute-1' }) });
    };
    const active = { status: 'active', clientId: 'client-1', serviceType: 'credit_restoration' };

    it('refuses 409 with the unmet blockers when the Compliance Gate is not cleared, and writes nothing', async () => {
      gateMock.mockResolvedValue({ records: gateRecordsFor(undefined, false), inCancellationWindow: false });
      dbMock.select.mockReturnValueOnce(limitRows([dispute])).mockReturnValueOnce(limitRows([active]));
      const response = await call();
      const json = await response.json();
      expect(response.status).toBe(409);
      expect(json.code).toBe('COMPLIANCE_GATE_BLOCKED');
      expect(json.blocking_checks.length).toBeGreaterThan(0);
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(recordFirstMock).not.toHaveBeenCalled();
    }, 30000);

    it('refuses 409 inside the Cancellation Window, and writes nothing', async () => {
      gateMock.mockResolvedValue({ records: gateRecordsFor(), inCancellationWindow: true });
      dbMock.select.mockReturnValueOnce(limitRows([dispute])).mockReturnValueOnce(limitRows([active]));
      const response = await call();
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'CANCELLATION_WINDOW_OPEN' });
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(recordFirstMock).not.toHaveBeenCalled();
    }, 30000);

    it('sends no dispute_sent email when another request sent it before the lock', async () => {
      const { triggerAutomation } = await import('@/lib/email-service');
      lockedRow.current = { ...lockedRow.current, sentAt: new Date('2026-12-14T00:00:00.000Z') };
      dbMock.select.mockReturnValueOnce(limitRows([dispute])).mockReturnValueOnce(limitRows([active])).mockReturnValueOnce(limitRows([{ ...dispute, status: 'sent' }]));
      dbMock.update.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })) });
      dbMock.insert.mockReturnValue({ values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined), onConflictDoUpdate: vi.fn().mockResolvedValue(undefined) }) });

      expect((await call()).status).toBe(200);
      expect(triggerAutomation).not.toHaveBeenCalled();
    }, 30000);

    const stored = { sentAt: new Date('2026-12-14T12:00:00.000Z'), submissionMethod: 'certified_mail', trackingNumber: 'T-1' };
    const sentBefore = () => {
      lockedRow.current = { ...lockedRow.current, ...stored };
      dbMock.select.mockReturnValueOnce(limitRows([dispute])).mockReturnValueOnce(limitRows([active])).mockReturnValue(limitRows([{ ...dispute, ...stored, status: 'sent' }]));
      dbMock.update.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })) });
      dbMock.insert.mockReturnValue({ values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined), onConflictDoUpdate: vi.fn().mockResolvedValue(undefined) }) });
    };
    const resend = async (changes: Record<string, unknown>) => {
      const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
      return PUT(new NextRequest('http://localhost/api/workspace/disputes/dispute-1', {
        method: 'PUT',
        body: JSON.stringify({ status: 'sent', sentAt: '2026-12-14T12:00:00.000Z', submissionMethod: 'certified_mail', submissionRecipient: 'Experian', trackingNumber: 'T-1', ...changes }),
      }), { params: Promise.resolve({ id: 'dispute-1' }) });
    };

    it.each([
      ['send day', { sentAt: '2026-12-13T12:00:00.000Z' }],
      ['method', { submissionMethod: 'online' }],
      ['tracking number', { trackingNumber: 'T-2' }],
      ['cleared tracking number', { trackingNumber: null }],
    ])('refuses a stale send with a different %s, and writes nothing', async (_name, changes) => {
      sentBefore();
      const response = await resend(changes);
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe('DISPUTE_CHANGED');
      expect(dbMock.update).not.toHaveBeenCalled();
    }, 30000);

    it('accepts an identical repeat, the same day at another time of day', async () => {
      sentBefore();
      expect((await resend({ sentAt: '2026-12-14T18:30:00.000Z' })).status).toBe(200);
    }, 30000);

    it('reads the report flag under a shared lock, before the engagement lock, and dates the dispute from it', async () => {
      const order: string[] = [];
      const updateValues: Record<string, unknown>[] = [];
      recordFirstMock.mockImplementation(async () => { order.push('engagement'); return { kind: 'created', event: { id: 'event-1' } }; });
      annualRows.current = [{ id: 'report-1', itemId: 'item-1', reportId: 'report-1', isAnnualDisclosure: true }];
      annualRows.order = order;
      dbMock.select
        .mockReturnValueOnce(limitRows([{ ...dispute, negativeItemId: 'item-1' }]))
        .mockReturnValueOnce(limitRows([{ id: 'item-1' }]))
        .mockReturnValueOnce(limitRows([active]))
        .mockReturnValueOnce(limitRows([{ ...dispute, status: 'sent' }]));
      dbMock.update.mockReturnValue({ set: vi.fn((values) => { order.push('update'); updateValues.push(values); return { where: vi.fn().mockResolvedValue(undefined) }; }) });
      dbMock.insert.mockReturnValue({ values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined), onConflictDoUpdate: vi.fn().mockResolvedValue(undefined) }) });

      expect((await call()).status).toBe(200);

      expect(order).toEqual(['report:share', 'engagement', 'update']);
      expect(updateValues[0].escalationReadyAt).toEqual(new Date('2027-02-02T00:00:00.000Z'));
    }, 30000);

    it('records the first package at the dispute sentAt when it is sent, and a second send creates no second event', async () => {
      const updated = { ...dispute, status: 'sent' };
      const run = async (kind: 'created' | 'existing') => {
        recordFirstMock.mockResolvedValue({ kind, event: { id: 'event-1' } });
        dbMock.select.mockReturnValueOnce(limitRows([dispute])).mockReturnValueOnce(limitRows([active])).mockReturnValueOnce(limitRows([updated]));
        dbMock.update.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })) });
        dbMock.insert.mockReturnValue({ values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined), onConflictDoUpdate: vi.fn().mockResolvedValue(undefined) }) });
        return call();
      };
      expect((await run('created')).status).toBe(200);
      expect((await run('existing')).status).toBe(200);
      expect(recordFirstMock).toHaveBeenNthCalledWith(1, expect.anything(), expect.objectContaining({ occurredAt: new Date('2026-12-14T00:00:00.000Z'), engagementId: 'eng-1' }));
      expect(recordFirstMock).toHaveBeenCalledTimes(2);
    }, 30000);
  });
});
