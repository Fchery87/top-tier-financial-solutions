import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const authMock = vi.hoisted(() => ({ getSession: vi.fn() }));
const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const storeMock = vi.hoisted(() => ({ createBankAuthorization: vi.fn(), revokeBankAuthorization: vi.fn(), listMaskedAuthorizations: vi.fn() }));
const configMock = vi.hoisted(() => ({ getPaymentsConfig: vi.fn() }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'user-agent': 'test', 'x-forwarded-for': '9.9.9.9' }) }));
vi.mock('@/lib/auth', () => ({ auth: { api: authMock } }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/payments/authorization-store', () => storeMock);
vi.mock('@/lib/payments/config', () => configMock);
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));

import { AUTHORIZATION_VERSION } from '@/lib/payments/authorization-text';
import { DELETE, GET, POST } from '@/app/api/portal/bank-authorization/route';

const body = {
  engagementId: 'e1', routingNumber: '021000021', accountNumber: '123456789', accountNumberConfirm: '123456789',
  accountType: 'checking', signerName: 'Pat Client', agree: true, authorizationVersion: AUTHORIZATION_VERSION,
};
const post = (value: unknown) => new Request('http://x/api/portal/bank-authorization', { method: 'POST', body: JSON.stringify(value) });

describe('portal bank authorization', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: 'Top Tier' });
  });

  it('rejects a signed-out request', async () => {
    authMock.getSession.mockResolvedValue(null);
    expect((await POST(post(body) as never)).status).toBe(401);
  });

  it('rejects mismatched account numbers and a missing agreement without calling the store', async () => {
    authMock.getSession.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.select.mockReturnValue(queryChain([{ id: 'c1' }]));
    expect((await POST(post({ ...body, accountNumberConfirm: '999999999' }) as never)).status).toBe(400);
    expect((await POST(post({ ...body, agree: false }) as never)).status).toBe(400);
    expect(storeMock.createBankAuthorization).not.toHaveBeenCalled();
  });

  it('creates an authorization for the signed-in client, never one named in the body', async () => {
    authMock.getSession.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.select.mockReturnValue(queryChain([{ id: 'c1' }]));
    storeMock.createBankAuthorization.mockResolvedValue({ result: 'created', authorizationId: 'a1', last4: '6789' });
    const res = await POST(post({ ...body, clientId: 'someone-else' }) as never);
    expect(res.status).toBe(201);
    expect(storeMock.createBankAuthorization).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'c1', ipAddress: '9.9.9.9' }));
    expect(JSON.stringify(await res.json())).not.toContain('123456789');
  });

  it('maps a store rejection to 400 with its code', async () => {
    authMock.getSession.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.select.mockReturnValue(queryChain([{ id: 'c1' }]));
    storeMock.createBankAuthorization.mockResolvedValue({ result: 'rejected', code: 'INVALID_ROUTING', reason: 'bad' });
    const res = await POST(post(body) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_ROUTING' });
  });

  it('returns 409 when a concurrent submit hits the one-active-authorization index', async () => {
    authMock.getSession.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.select.mockReturnValue(queryChain([{ id: 'c1' }]));
    storeMock.createBankAuthorization.mockRejectedValue(
      Object.assign(new Error('insert failed'), { code: '23505', constraint: 'bank_authorizations_one_active_per_engagement' }),
    );
    const res = await POST(post(body) as never);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Your authorization was just saved. Reload the page to see it.' });
  });

  it('returns a generic 500 that leaks neither the account nor the routing number', async () => {
    authMock.getSession.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.select.mockReturnValue(queryChain([{ id: 'c1' }]));
    storeMock.createBankAuthorization.mockRejectedValue(
      new Error('Failed query: insert ... params: 021000021,123456789,enc:abcdef'),
    );
    const res = await POST(post(body) as never);
    expect(res.status).toBe(500);
    const text = JSON.stringify(await res.json());
    expect(text).toContain('Could not save your bank details. Try again.');
    expect(text).not.toContain('123456789');
    expect(text).not.toContain('021000021');
  });

  it('revokes only for the signed-in client', async () => {
    authMock.getSession.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.select.mockReturnValue(queryChain([{ id: 'c1' }]));
    storeMock.revokeBankAuthorization.mockResolvedValue({ result: 'revoked' });
    const res = await DELETE(new Request('http://x', { method: 'DELETE', body: JSON.stringify({ authorizationId: 'a1' }) }) as never);
    expect(res.status).toBe(200);
    expect(storeMock.revokeBankAuthorization).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'c1', authorizationId: 'a1', by: 'client' }));
  });

  it('returns masked data and the wording on GET', async () => {
    authMock.getSession.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'c1' }]))
      .mockReturnValueOnce(queryChain([{ id: 'e1', serviceType: 'credit_restoration' }]))
      .mockReturnValueOnce(queryChain([]));
    storeMock.listMaskedAuthorizations.mockResolvedValue([{ id: 'a1', last4: '6789' }]);
    const json = await (await GET()).json();
    expect(json).toMatchObject({ enabled: true, version: AUTHORIZATION_VERSION, holdDays: 10 });
    expect(json.text).toContain('Top Tier');
    expect(json.authorizations[0].last4).toBe('6789');
  });
});
