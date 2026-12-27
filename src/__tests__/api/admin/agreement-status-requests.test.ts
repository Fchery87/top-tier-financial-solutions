import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { adminUser } from '@/__tests__/fixtures/capability';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const logServerEventMock = vi.hoisted(() => vi.fn());
const requestHooksMock = vi.hoisted(() => ({ onAgreementCancelled: vi.fn(), onAgreementExpired: vi.fn(), onAgreementSigned: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: logServerEventMock }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock('@/lib/client-requests/hooks', () => requestHooksMock);

import { PUT } from '@/app/api/workspace/agreements/[id]/route';

const context = { params: Promise.resolve({ id: 'agr-1' }) };
const put = (body: unknown) => PUT(new NextRequest('http://localhost/api/workspace/agreements/agr-1', { method: 'PUT', body: JSON.stringify(body) }), context);
const dialect = new PgDialect();

describe('PUT /api/workspace/agreements/[id] status transitions and request hooks', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  it('cancels an agreement only from pending/signed/expired in the UPDATE where clause and runs hook', async () => {
    const update = queryChain([{ clientId: 'client-1' }]);
    dbMock.update.mockReturnValue(update);
    const response = await put({ type: 'agreement', status: 'cancelled' });
    expect(response.status).toBe(200);
    expect(update.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' }));
    const whereSql = dialect.sqlToQuery(update.where.mock.calls[0][0] as SQL);
    expect(whereSql.params).toEqual(['agr-1', 'pending', 'signed', 'expired']);
    expect(requestHooksMock.onAgreementCancelled).toHaveBeenCalledWith('client-1', expect.any(Date));
    expect(requestHooksMock.onAgreementExpired).not.toHaveBeenCalled();
  });

  it('marks an agreement expired only from pending in the UPDATE where clause and runs hook', async () => {
    const update = queryChain([{ clientId: 'client-1' }]);
    dbMock.update.mockReturnValue(update);
    const response = await put({ type: 'agreement', status: 'expired' });
    expect(response.status).toBe(200);
    const whereSql = dialect.sqlToQuery(update.where.mock.calls[0][0] as SQL);
    expect(whereSql.params).toEqual(['agr-1', 'pending']);
    expect(requestHooksMock.onAgreementExpired).toHaveBeenCalledWith('client-1', expect.any(Date));
    expect(requestHooksMock.onAgreementCancelled).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'expired'] as const)('returns 404 and runs no hooks when the agreement does not exist for status %s', async (status) => {
    dbMock.update.mockReturnValue(queryChain([]));
    dbMock.select.mockReturnValue(queryChain([]));

    const response = await put({ type: 'agreement', status });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Agreement not found' });
    expect(requestHooksMock.onAgreementCancelled).not.toHaveBeenCalled();
    expect(requestHooksMock.onAgreementExpired).not.toHaveBeenCalled();
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });

  it('returns 409 AGREEMENT_STATUS_LOCKED and runs no hooks when an existing agreement is not in an allowed source status', async () => {
    dbMock.update.mockReturnValue(queryChain([]));
    dbMock.select.mockReturnValue(queryChain([{ id: 'agr-1' }]));

    const response = await put({ type: 'agreement', status: 'expired' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'AGREEMENT_STATUS_LOCKED' });
    expect(requestHooksMock.onAgreementExpired).not.toHaveBeenCalled();
    expect(requestHooksMock.onAgreementCancelled).not.toHaveBeenCalled();
  });

  it.each(['pending', 'draft'] as const)('never reopens or moves an existing agreement to %s (409 AGREEMENT_STATUS_LOCKED, no update)', async (status) => {
    dbMock.select.mockReturnValue(queryChain([{ id: 'agr-1' }]));

    const response = await put({ type: 'agreement', status });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'AGREEMENT_STATUS_LOCKED' });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(requestHooksMock.onAgreementCancelled).not.toHaveBeenCalled();
    expect(requestHooksMock.onAgreementExpired).not.toHaveBeenCalled();
  });

  it.each(['pending', 'draft'] as const)('returns 404 when moving a missing agreement to %s', async (status) => {
    dbMock.select.mockReturnValue(queryChain([]));

    const response = await put({ type: 'agreement', status });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Agreement not found' });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });

  it('refuses to mark an agreement signed: signing happens only in the client portal', async () => {
    const response = await put({ type: 'agreement', status: 'signed' });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/portal signing flow/);
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(requestHooksMock.onAgreementSigned).not.toHaveBeenCalled();
  });

  it.each(['bogus', 'SIGNED', '', null, undefined, 42, ['signed'], { status: 'signed' }])('rejects the status %j before writing', async (status) => {
    const response = await put({ type: 'agreement', status });
    expect(response.status).toBe(400);
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(requestHooksMock.onAgreementSigned).not.toHaveBeenCalled();
  });

  it('rejects a non-text cancellation reason before writing', async () => {
    const response = await put({ type: 'agreement', status: 'cancelled', cancellationReason: { x: 1 } });
    expect(response.status).toBe(400);
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it('still allows updating a draft template with unfinished or broken placeholders', async () => {
    dbMock.update.mockReturnValue(queryChain([{ id: 'agr-1' }]));
    const response = await put({
      type: 'template',
      name: 'WIP Template',
      content: '<p>{{unfinished {<span>{company_address}</span>}</p>',
    });
    expect(response.status).toBe(200);
    expect(dbMock.update).toHaveBeenCalledTimes(1);
  });

  it('returns 404 without error-logging when updating a template that does not exist', async () => {
    const update = queryChain([]);
    dbMock.update.mockReturnValue(update);

    const response = await put({
      type: 'template',
      name: 'Missing Template',
      content: '<p>Content</p>',
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Template not found' });
    expect(update.returning).toHaveBeenCalledTimes(1);
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });

  it('returns 401 before touching the database when unauthorized for a template or agreement update', async () => {
    requireCapabilityMock.mockResolvedValue(null);

    const templateRes = await put({ type: 'template', name: 'X' });
    const agreementRes = await put({ type: 'agreement', status: 'cancelled' });

    expect(templateRes.status).toBe(401);
    expect(agreementRes.status).toBe(401);
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error')).toEqual([]);
  });
});
