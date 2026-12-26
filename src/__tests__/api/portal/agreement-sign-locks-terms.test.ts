import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), transaction: vi.fn() }));
const lockMock = vi.hoisted(() => vi.fn());
const getSessionMock = vi.hoisted(() => vi.fn());

const requestHooksMock = vi.hoisted(() => ({ onAgreementSigned: vi.fn(), onAgreementExpired: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
const portalClientMock = vi.hoisted(() => ({ findPortalClientId: vi.fn(async () => 'client-1') }));
vi.mock('@/lib/portal/client', () => portalClientMock);
vi.mock('@/lib/client-requests/hooks', () => requestHooksMock);
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: getSessionMock } } }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers({ 'user-agent': 'vitest' })) }));
vi.mock('@/lib/client-fee-terms-store', () => ({ lockTermsForAgreement: lockMock }));
vi.mock('@/lib/client-display-identity', () => ({ decryptClientName: () => ({ fullName: 'Jo Client' }) }));

describe('POST /api/portal/agreement/sign', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    portalClientMock.findPortalClientId.mockResolvedValue('client-1');
    getSessionMock.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  });

  it('signs the agreement and locks its fee terms in one transaction', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'a', lastName: 'b' }]))
      .mockReturnValueOnce(queryChain([{ id: 'agr-1', clientId: 'client-1', status: 'pending', content: '<p>{{client_signature}}</p>', expiresAt: null }]))
      .mockReturnValueOnce(queryChain([]));
    lockMock.mockResolvedValue({ result: 'locked' });
    const signUpdate = queryChain([{ id: 'agr-1' }]);
    dbMock.update.mockReturnValueOnce(signUpdate).mockReturnValue(queryChain(undefined));
    dbMock.insert.mockReturnValue(queryChain(undefined));

    const { POST } = await import('@/app/api/portal/agreement/sign/route');
    const response = await POST(new NextRequest('http://localhost/x', {
      method: 'POST',
      body: JSON.stringify({ agreementId: 'agr-1', signatureData: 'Jo Client', signatureType: 'typed' }),
    }));

    expect(response.status).toBe(200);
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
    expect(signUpdate.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'signed' }));
    expect(lockMock).toHaveBeenCalledWith(dbMock, { agreementId: 'agr-1', now: expect.any(Date) });
    expect(requestHooksMock.onAgreementSigned).toHaveBeenCalledWith('client-1', expect.any(Date));

    // CROA: end of the 3rd business day (federal holidays skipped, 23:59:59.999 Pago Pago), not signedAt + 3 weekdays.
    const stored = signUpdate.set.mock.calls[0][0] as { signedAt: Date; cancellationDeadline: Date };
    const { computeCancellationDeadline } = await import('@/lib/client-agreements/business-days');
    expect(stored.cancellationDeadline).toEqual(computeCancellationDeadline(stored.signedAt));
    expect(stored.cancellationDeadline.toISOString()).toMatch(/T10:59:59\.999Z$/);
    const body = await response.json();
    expect(body.cancellation_deadline).toBe(stored.cancellationDeadline.toISOString());
    expect(body.cancellation_deadline_label).toMatch(/at 11:59 PM SST \(\d{1,2}:59 AM ET the next day\)$/);
  });

  it('does not report success when locking fails', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'a', lastName: 'b' }]))
      .mockReturnValueOnce(queryChain([{ id: 'agr-1', clientId: 'client-1', status: 'pending', content: 'x', expiresAt: null }]))
      .mockReturnValueOnce(queryChain([]));
    dbMock.update.mockReturnValue(queryChain([{ id: 'agr-1' }]));
    lockMock.mockRejectedValue(new Error('boom'));

    const { POST } = await import('@/app/api/portal/agreement/sign/route');
    const response = await POST(new NextRequest('http://localhost/x', {
      method: 'POST',
      body: JSON.stringify({ agreementId: 'agr-1', signatureData: 'Jo Client', signatureType: 'typed' }),
    }));

    expect(response.status).toBe(500);
  });

  it('aborts the signature with 409 FEE_TERMS_CHANGED when the lock rejects', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'a', lastName: 'b' }]))
      .mockReturnValueOnce(queryChain([{ id: 'agr-1', clientId: 'client-1', status: 'pending', content: 'x', expiresAt: null }]))
      .mockReturnValueOnce(queryChain([]));
    dbMock.update.mockReturnValue(queryChain([{ id: 'agr-1' }]));
    lockMock.mockResolvedValue({ result: 'rejected', status: 409, code: 'FEE_TERMS_CHANGED', error: 'Terms changed since this agreement was sent; re-send it' });

    const { POST } = await import('@/app/api/portal/agreement/sign/route');
    const response = await POST(new NextRequest('http://localhost/x', {
      method: 'POST',
      body: JSON.stringify({ agreementId: 'agr-1', signatureData: 'Jo Client', signatureType: 'typed' }),
    }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'FEE_TERMS_CHANGED' });
    expect(dbMock.insert).not.toHaveBeenCalled(); // no follow-up task: the transaction threw and the sign was refused
    expect(requestHooksMock.onAgreementSigned).not.toHaveBeenCalled();
  });

  it('returns 409 and does not lock when the agreement is no longer pending', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'a', lastName: 'b' }]))
      .mockReturnValueOnce(queryChain([{ id: 'agr-1', clientId: 'client-1', status: 'pending', content: 'x', expiresAt: null }]))
      .mockReturnValueOnce(queryChain([]));
    dbMock.update.mockReturnValue(queryChain([]));

    const { POST } = await import('@/app/api/portal/agreement/sign/route');
    const response = await POST(new NextRequest('http://localhost/x', {
      method: 'POST',
      body: JSON.stringify({ agreementId: 'agr-1', signatureData: 'Jo Client', signatureType: 'typed' }),
    }));

    expect(response.status).toBe(409);
    expect(lockMock).not.toHaveBeenCalled();
  });

  it('marks an expired agreement and closes its signature request', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1', email: 'jo@example.com', firstName: 'a', lastName: 'b' }]))
      .mockReturnValueOnce(queryChain([{ id: 'agr-1', clientId: 'client-1', status: 'pending', content: 'x', expiresAt: new Date('2020-01-01T00:00:00Z') }]));
    const expireUpdate = queryChain([{ id: 'agr-1' }]);
    dbMock.update.mockReturnValueOnce(expireUpdate);

    const { POST } = await import('@/app/api/portal/agreement/sign/route');
    const response = await POST(new NextRequest('http://localhost/x', {
      method: 'POST',
      body: JSON.stringify({ agreementId: 'agr-1', signatureData: 'Jo Client', signatureType: 'typed' }),
    }));

    expect(response.status).toBe(400);
    expect(expireUpdate.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'expired' }));
    expect(requestHooksMock.onAgreementExpired).toHaveBeenCalledWith('client-1', expect.any(Date));
    expect(requestHooksMock.onAgreementSigned).not.toHaveBeenCalled();
  });
});
