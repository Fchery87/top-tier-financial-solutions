import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';
import { describeBlocker, type Blocker } from '@/lib/billing-readiness';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => ({ createRoundDraft: vi.fn(), createLateRemovalsDraft: vi.fn(), issueRoundInvoice: vi.fn(), listRoundInvoices: vi.fn() }));
const chargeStoreMock = vi.hoisted(() => ({ reviewCharge: vi.fn() }));
const logMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/round-invoice-store', () => storeMock);
vi.mock('@/lib/deletion-charge-store', () => chargeStoreMock);
vi.mock('@/lib/server-logger', () => ({ logServerEvent: logMock }));

const clientContext = { params: Promise.resolve({ id: 'client-1' }) };
const invoiceContext = { params: Promise.resolve({ id: 'inv-1' }) };
const chargeContext = { params: Promise.resolve({ id: 'dc1' }) };
const json = (method: string, body?: unknown) =>
  new NextRequest('http://localhost/x', { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { 'x-forwarded-for': '9.9.9.9' } });

describe('round invoice routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  it('refuses both routes without billing:client', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const rounds = await import('@/app/api/workspace/clients/[id]/round-invoices/route');
    const issue = await import('@/app/api/workspace/billing/invoices/[id]/issue/route');
    expect((await rounds.GET(new Request('http://localhost/x'), clientContext)).status).toBe(403);
    expect((await rounds.POST(json('POST', { engagementId: 'e1', round: 1 }), clientContext)).status).toBe(403);
    expect((await rounds.POST(json('POST', { engagementId: 'e1', lateRemovals: true }), clientContext)).status).toBe(403);
    expect((await issue.POST(json('POST'), invoiceContext)).status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledTimes(4);
    expect(requireCapabilityMock).toHaveBeenCalledWith('billing:client');
    expect(storeMock.createRoundDraft).not.toHaveBeenCalled();
    expect(storeMock.createLateRemovalsDraft).not.toHaveBeenCalled();
    expect(storeMock.issueRoundInvoice).not.toHaveBeenCalled();
    expect(storeMock.listRoundInvoices).not.toHaveBeenCalled();
  });

  it('lists the client round invoices', async () => {
    storeMock.listRoundInvoices.mockResolvedValue([{ id: 'inv-1' }]);
    const { GET } = await import('@/app/api/workspace/clients/[id]/round-invoices/route');
    const response = await GET(new Request('http://localhost/x'), clientContext);
    expect(storeMock.listRoundInvoices).toHaveBeenCalledWith('client-1');
    await expect(response.json()).resolves.toEqual({ invoices: [{ id: 'inv-1' }] });
  });

  it('POST drafts the round with the actor and ip', async () => {
    storeMock.createRoundDraft.mockResolvedValue({ result: 'created', invoiceId: 'inv-1', totalCents: 15000 });
    const { POST } = await import('@/app/api/workspace/clients/[id]/round-invoices/route');
    const response = await POST(json('POST', { engagementId: 'e1', round: 2 }), clientContext);
    expect(response.status).toBe(201);
    expect(storeMock.createRoundDraft).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'client-1', engagementId: 'e1', round: 2, actorUserId: adminUser.id, ipAddress: '9.9.9.9',
    }));
    await expect(response.json()).resolves.toEqual({ invoice_id: 'inv-1', total_cents: 15000 });
  });

  it.each([
    ['NOTHING_TO_BILL', 409],
    ['ROUND_ALREADY_INVOICED', 409],
    ['ENGAGEMENT_NOT_FOUND', 404],
  ])('POST maps %s to %i', async (code, status) => {
    storeMock.createRoundDraft.mockResolvedValue({ result: 'rejected', status, code, error: 'nope' });
    const { POST } = await import('@/app/api/workspace/clients/[id]/round-invoices/route');
    const response = await POST(json('POST', { engagementId: 'e1', round: 1 }), clientContext);
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ code, error: 'nope' });
  });

  it('POST rejects a bad round, negative round, or both keys before the store', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/round-invoices/route');
    expect((await POST(json('POST', { engagementId: 'e1', round: 0 }), clientContext)).status).toBe(400);
    expect((await POST(json('POST', { engagementId: 'e1', round: -1 }), clientContext)).status).toBe(400);
    expect((await POST(json('POST', { engagementId: 'e1', round: 1.5 }), clientContext)).status).toBe(400);
    expect((await POST(json('POST', { round: 1 }), clientContext)).status).toBe(400);
    expect((await POST(json('POST', { engagementId: 'e1', round: 1, lateRemovals: true }), clientContext)).status).toBe(400);
    expect((await POST(json('POST', { engagementId: 'e1', lateRemovals: false }), clientContext)).status).toBe(400);
    expect((await POST(json('POST', { engagementId: 'e1' }), clientContext)).status).toBe(400);
    expect(storeMock.createRoundDraft).not.toHaveBeenCalled();
    expect(storeMock.createLateRemovalsDraft).not.toHaveBeenCalled();
  });

  it('POST with lateRemovals: true drafts a late-removals invoice with actor and ip', async () => {
    storeMock.createLateRemovalsDraft.mockResolvedValue({ result: 'created', invoiceId: 'inv-late', totalCents: 25000 });
    const { POST } = await import('@/app/api/workspace/clients/[id]/round-invoices/route');
    const response = await POST(json('POST', { engagementId: 'e1', lateRemovals: true }), clientContext);
    expect(response.status).toBe(201);
    expect(storeMock.createLateRemovalsDraft).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'client-1', engagementId: 'e1', actorUserId: adminUser.id, ipAddress: '9.9.9.9',
    }));
    expect(storeMock.createRoundDraft).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({ invoice_id: 'inv-late', total_cents: 25000 });
  });

  it('POST maps LATE_INVOICE_DRAFT_EXISTS to 409', async () => {
    storeMock.createLateRemovalsDraft.mockResolvedValue({
      result: 'rejected', status: 409, code: 'LATE_INVOICE_DRAFT_EXISTS', error: 'Issue or void the draft first',
    });
    const { POST } = await import('@/app/api/workspace/clients/[id]/round-invoices/route');
    const response = await POST(json('POST', { engagementId: 'e1', lateRemovals: true }), clientContext);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ code: 'LATE_INVOICE_DRAFT_EXISTS', error: 'Issue or void the draft first' });
  });

  it('issue maps INVOICE_NOT_PAYABLE to 409 with blockers and their messages', async () => {
    const blockers: Blocker[] = [{ kind: 'pay_per_delete_line_unverified' }, { kind: 'no_services_rendered' }];
    storeMock.issueRoundInvoice.mockResolvedValue({ result: 'rejected', status: 409, code: 'INVOICE_NOT_PAYABLE', error: 'not yet', blockers });
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/issue/route');
    const response = await POST(json('POST'), invoiceContext);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      code: 'INVOICE_NOT_PAYABLE',
      error: 'not yet',
      blockers,
      messages: blockers.map(describeBlocker),
    });
  });

  it.each([
    ['NOT_FOUND', 404],
    ['NOT_DRAFT', 409],
    ['TOTAL_MISMATCH', 409],
  ])('issue maps %s to %i', async (code, status) => {
    storeMock.issueRoundInvoice.mockResolvedValue({ result: 'rejected', status, code, error: 'nope' });
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/issue/route');
    const response = await POST(json('POST'), invoiceContext);
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ code, error: 'nope' });
  });

  it('issue passes the actor and ip', async () => {
    storeMock.issueRoundInvoice.mockResolvedValue({ result: 'issued' });
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/issue/route');
    const response = await POST(json('POST'), invoiceContext);
    expect(response.status).toBe(200);
    expect(storeMock.issueRoundInvoice).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: 'inv-1', actorUserId: adminUser.id, ipAddress: '9.9.9.9' }));
    await expect(response.json()).resolves.toEqual({ status: 'pending' });
  });
});

describe('deletion charge verify auto-draft', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  const verify = async () => {
    const { PATCH } = await import('@/app/api/workspace/deletion-charges/[id]/route');
    return PATCH(json('PATCH', { clientId: 'client-1', action: 'verify' }), chargeContext);
  };

  it('drafts the round when the verify leaves it ready', async () => {
    chargeStoreMock.reviewCharge.mockResolvedValue({ result: 'updated', status: 'verified', roundReady: true, engagementId: 'e1', round: 2 });
    storeMock.createRoundDraft.mockResolvedValue({ result: 'created', invoiceId: 'inv-7', totalCents: 100 });
    const response = await verify();
    expect(storeMock.createRoundDraft).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'client-1', engagementId: 'e1', round: 2, actorUserId: adminUser.id, ipAddress: '9.9.9.9',
    }));
    await expect(response.json()).resolves.toEqual({ status: 'verified', draft_invoice_id: 'inv-7' });
  });

  it('does not draft when the round is not ready', async () => {
    chargeStoreMock.reviewCharge.mockResolvedValue({ result: 'updated', status: 'verified', roundReady: false, engagementId: 'e1', round: 2 });
    const response = await verify();
    expect(storeMock.createRoundDraft).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({ status: 'verified', draft_invoice_id: null });
  });

  it.each(['NOTHING_TO_BILL', 'ROUND_ALREADY_INVOICED'])('swallows %s and still returns the verify', async (code) => {
    chargeStoreMock.reviewCharge.mockResolvedValue({ result: 'updated', status: 'verified', roundReady: true, engagementId: 'e1', round: 2 });
    storeMock.createRoundDraft.mockResolvedValue({ result: 'rejected', status: 409, code, error: 'nope' });
    const response = await verify();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'verified', draft_invoice_id: null });
  });

  it('still returns the verify when drafting throws, and logs it', async () => {
    chargeStoreMock.reviewCharge.mockResolvedValue({ result: 'updated', status: 'verified', roundReady: true, engagementId: 'e1', round: 2 });
    storeMock.createRoundDraft.mockRejectedValue(new Error('db down'));
    const response = await verify();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'verified', draft_invoice_id: null, draft_error: 'DRAFT_FAILED' });
    expect(logMock).toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
  });
});
