import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));

const archivedRow = () => queryChain([{ archivedAt: new Date('2026-12-01T00:00:00Z') }]);
const activeRow = () => queryChain([{ archivedAt: null }]);
const post = (url: string, body: unknown) => new NextRequest(`http://localhost${url}`, { method: 'POST', body: JSON.stringify(body) });

beforeEach(() => {
  vi.resetAllMocks();
  requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 'staff@example.com', role: 'staff' });
});

describe('isClientArchived', () => {
  it('is true only when the client row has an archived_at', async () => {
    const { isClientArchived } = await import('@/lib/client-workspace/client-active');
    dbMock.select.mockReturnValueOnce(archivedRow()).mockReturnValueOnce(activeRow()).mockReturnValueOnce(queryChain([]));
    expect(await isClientArchived('c1')).toBe(true);
    expect(await isClientArchived('c1')).toBe(false);
    expect(await isClientArchived('missing')).toBe(false);
  });
});

describe('archived clients get no new billing', () => {
  it('createInvoice refuses with 409 CLIENT_ARCHIVED before reading the engagement', async () => {
    dbMock.select.mockReturnValueOnce(archivedRow());
    const { createInvoice } = await import('@/lib/billing-store');
    const result = await createInvoice({ clientId: 'c1', serviceEngagementId: 'e1', servicesRenderedEventId: null, invoiceServiceType: null, amountCents: undefined, description: null, dueDate: null, actorUserId: 'staff-1', ipAddress: null, now: new Date() });
    expect(result).toMatchObject({ result: 'rejected', status: 409, code: 'CLIENT_ARCHIVED' });
    expect(dbMock.select).toHaveBeenCalledTimes(1);
  });

  it('POST /api/workspace/billing maps it to a 409 with the code', async () => {
    dbMock.select.mockReturnValueOnce(archivedRow());
    const { POST } = await import('@/app/api/workspace/billing/route');
    const response = await POST(post('/api/workspace/billing', { clientId: 'c1', serviceEngagementId: 'e1' }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'CLIENT_ARCHIVED' });
  });

  it('collectInvoice refuses CLIENT_ARCHIVED and opens no transaction', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'i1', clientId: 'c1', serviceEngagementId: 'e1', status: 'pending', amount: 1000, issuedAt: new Date(), invoiceNumber: 'INV-1' }]))
      .mockReturnValueOnce(archivedRow());
    const { collectInvoice } = await import('@/lib/payments/collect-invoice');
    const result = await collectInvoice({ invoiceId: 'i1', clientId: 'c1', method: 'ach', expectedAmountCents: 1000, actorUserId: 'staff-1', ipAddress: null, now: new Date() });
    expect(result).toMatchObject({ result: 'refused', code: 'CLIENT_ARCHIVED' });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('POST /clients/[id]/payments/collect returns 409 CLIENT_ARCHIVED', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'i1', clientId: 'c1', serviceEngagementId: 'e1', status: 'pending', amount: 1000, issuedAt: new Date(), invoiceNumber: 'INV-1' }]))
      .mockReturnValueOnce(archivedRow());
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
    const { POST } = await import('@/app/api/workspace/clients/[id]/payments/collect/route');
    const response = await POST(post('/api/workspace/clients/c1/payments/collect', { invoiceId: 'i1', method: 'ach', expectedAmountCents: 1000 }), { params: Promise.resolve({ id: 'c1' }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'CLIENT_ARCHIVED' });
  });

  it('createRoundDraft and issueRoundInvoice refuse CLIENT_ARCHIVED', async () => {
    const { createRoundDraft, issueRoundInvoice } = await import('@/lib/round-invoice-store');
    dbMock.select.mockReturnValueOnce(archivedRow());
    expect(await createRoundDraft({ clientId: 'c1', engagementId: 'e1', round: 1, actorUserId: 's', ipAddress: null, now: new Date() }))
      .toMatchObject({ result: 'rejected', status: 409, code: 'CLIENT_ARCHIVED' });
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'i1', clientId: 'c1', status: 'draft', disputeRound: 1, serviceEngagementId: 'e1' }]))
      .mockReturnValueOnce(archivedRow());
    expect(await issueRoundInvoice({ invoiceId: 'i1', actorUserId: 's', ipAddress: null, now: new Date() }))
      .toMatchObject({ result: 'rejected', status: 409, code: 'CLIENT_ARCHIVED' });
  });
});

describe('collect preview and letter rewrite refuse archived clients', () => {
  it('previewCollection refuses CLIENT_ARCHIVED without evaluating the gate', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'i1', clientId: 'c1', serviceEngagementId: 'e1', status: 'pending', amount: 1000, issuedAt: new Date(), invoiceNumber: 'INV-1' }]))
      .mockReturnValueOnce(archivedRow());
    const { previewCollection } = await import('@/lib/payments/collect-invoice');
    const result = await previewCollection({ invoiceId: 'i1', clientId: 'c1', method: 'ach', now: new Date() });
    expect(result).toMatchObject({ result: 'refused', code: 'CLIENT_ARCHIVED' });
    expect(dbMock.select).toHaveBeenCalledTimes(2);
  });

  it('POST /api/workspace/disputes/[id]/letter/rewrite returns 409 CLIENT_ARCHIVED before reading the letter', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'd1', clientId: 'c1', letterContent: 'Letter', status: 'draft', sentAt: null }])).mockReturnValueOnce(archivedRow());
    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    const response = await POST(post('/api/workspace/disputes/d1/letter/rewrite', { mode: 'rewrite' }), { params: Promise.resolve({ id: 'd1' }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'CLIENT_ARCHIVED' });
    expect(dbMock.update).not.toHaveBeenCalled();
  });
});

describe('archived clients: mark-sent, manual letter save and automation email', () => {
  const put = (url: string, body: unknown) => new NextRequest(`http://localhost${url}`, { method: 'PUT', body: JSON.stringify(body) });
  const dispute = { id: 'd1', clientId: 'c1', negativeItemId: null, status: 'draft', sentAt: null, responseDeadline: null };
  const idCtx = { params: Promise.resolve({ id: 'd1' }) };

  it('PUT /disputes/[id] refuses to mark a dispute sent (409) and writes nothing', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([dispute])).mockReturnValueOnce(archivedRow());
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    const response = await PUT(put('/api/workspace/disputes/d1', { status: 'sent', submissionMethod: 'mail', submissionRecipient: 'Experian', submissionDate: '2026-12-01' }), idCtx);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'CLIENT_ARCHIVED' });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('PUT /disputes/[id] refuses a manual letter save (409) before the workflow runs', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([dispute])).mockReturnValueOnce(archivedRow());
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    const response = await PUT(put('/api/workspace/disputes/d1', { letterContent: 'Edited' }), idCtx);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'CLIENT_ARCHIVED' });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('PUT /disputes/[id] recording a response outcome is not blocked by the archived guard', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([dispute]));
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    const response = await PUT(put('/api/workspace/disputes/d1', { outcome: 'verified' }), idCtx);
    // Reaches its own response-review validation (400), never the archived check.
    expect(response.status).toBe(400);
    expect(dbMock.select).toHaveBeenCalledTimes(1);
  });

  it('PUT /disputes/[id]/letter refuses a manual save (409) and 404s a missing dispute', async () => {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/letter/route');
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1' }])).mockReturnValueOnce(archivedRow());
    const archived = await PUT(put('/api/workspace/disputes/d1/letter', { letterContent: 'Edited' }), idCtx);
    expect(archived.status).toBe(409);
    expect(await archived.json()).toMatchObject({ code: 'CLIENT_ARCHIVED' });
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const missing = await PUT(put('/api/workspace/disputes/d1/letter', { letterContent: 'Edited' }), idCtx);
    expect(missing.status).toBe(404);
  });
});

describe('archived clients get no new letter work', () => {
  it('POST /api/workspace/disputes returns 409 CLIENT_ARCHIVED', async () => {
    dbMock.select.mockReturnValueOnce(archivedRow());
    const { POST } = await import('@/app/api/workspace/disputes/route');
    const response = await POST(post('/api/workspace/disputes', { clientId: 'c1', bureau: 'experian', disputeReason: 'Not mine' }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'CLIENT_ARCHIVED' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('POST /api/workspace/disputes/generate-letter returns 409 CLIENT_ARCHIVED', async () => {
    dbMock.select.mockReturnValueOnce(archivedRow());
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
    const response = await POST(post('/api/workspace/disputes/generate-letter', { clientId: 'c1', bureau: 'experian', reasonCodes: ['not_mine'] }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'CLIENT_ARCHIVED' });
  });

  it('POST /api/workspace/dispute-cycles returns 409 CLIENT_ARCHIVED', async () => {
    dbMock.select.mockReturnValueOnce(archivedRow());
    const { POST } = await import('@/app/api/workspace/dispute-cycles/route');
    const response = await POST(post('/api/workspace/dispute-cycles', { client_id: 'c1', service_engagement_id: 'e1', cycle_number: 1, item_selection: [] }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'CLIENT_ARCHIVED' });
  });

  it('POST /api/workspace/disputes/[id]/quick-redispute returns 409 CLIENT_ARCHIVED', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'd1', clientId: 'c1', outcome: 'verified' }])).mockReturnValueOnce(archivedRow());
    const { POST } = await import('@/app/api/workspace/disputes/[id]/quick-redispute/route');
    const response = await POST(post('/api/workspace/disputes/d1/quick-redispute', {}), { params: Promise.resolve({ id: 'd1' }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'CLIENT_ARCHIVED' });
  });
});
