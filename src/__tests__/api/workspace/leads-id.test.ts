// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const recordAdminActivityMock = vi.hoisted(() => vi.fn());
const logServerEventMock = vi.hoisted(() => vi.fn());
const txMock = vi.hoisted(() => ({ delete: vi.fn() }));
const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: recordAdminActivityMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: logServerEventMock }));

const VALID_LEAD_ID = '6f1c2a8e-4b5d-4e7f-9a1b-2c3d4e5f6a7b';
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

function expectNoErrorLog() {
  const errorCalls = logServerEventMock.mock.calls.filter(([entry]) => entry?.level === 'error');
  expect(errorCalls).toEqual([]);
}

describe('/api/workspace/leads/[id] id validation and missing records', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof txMock) => unknown) => callback(txMock));
  });

  it('GET returns 404 without querying or error-logging when id is not a valid uuid', async () => {
    const { GET } = await import('@/app/api/workspace/leads/[id]/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/leads/not-a-uuid'), ctx('not-a-uuid'));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Lead not found' });
    expect(dbMock.select).not.toHaveBeenCalled();
    expectNoErrorLog();
  });

  it('PUT returns 404 without querying, writing, or error-logging when id is not a valid uuid', async () => {
    const { PUT } = await import('@/app/api/workspace/leads/[id]/route');
    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/leads/not-a-uuid', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'contacted' }),
      }),
      ctx('not-a-uuid'),
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Lead not found' });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.select).not.toHaveBeenCalled();
    expectNoErrorLog();
  });

  it('DELETE returns 404 without querying, writing an audit entry, or error-logging when id is not a valid uuid', async () => {
    const { DELETE } = await import('@/app/api/workspace/leads/[id]/route');
    const response = await DELETE(
      new NextRequest('http://localhost/api/workspace/leads/not-a-uuid', { method: 'DELETE' }),
      ctx('not-a-uuid'),
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Lead not found' });
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(txMock.delete).not.toHaveBeenCalled();
    expect(recordAdminActivityMock).not.toHaveBeenCalled();
    expectNoErrorLog();
  });

  it('DELETE returns 404 and writes no audit entry when a well-formed uuid does not exist', async () => {
    txMock.delete.mockReturnValue(queryChain([]));
    const { DELETE } = await import('@/app/api/workspace/leads/[id]/route');
    const response = await DELETE(
      new NextRequest(`http://localhost/api/workspace/leads/${VALID_LEAD_ID}`, { method: 'DELETE' }),
      ctx(VALID_LEAD_ID),
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Lead not found' });
    expect(recordAdminActivityMock).not.toHaveBeenCalled();
    expectNoErrorLog();
  });

  it.each([
    ['an upper-case uuid', VALID_LEAD_ID.toUpperCase()],
    ['a uuid without hyphens', VALID_LEAD_ID.replaceAll('-', '')],
    ['a uuid in braces', `{${VALID_LEAD_ID}}`],
    ['a uuid without a version digit, which Postgres accepts', '12345678-1234-0000-0000-123456789abc'],
  ])('still looks up %s', async (_label, id) => {
    dbMock.select.mockReturnValue(queryChain([{ id, firstName: 'Lead' }]));
    const { GET } = await import('@/app/api/workspace/leads/[id]/route');
    const response = await GET(new NextRequest(`http://localhost/api/workspace/leads/${encodeURIComponent(id)}`), ctx(id));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id, first_name: 'Lead' });
  });

  it('checks authorization before id validation on GET, PUT, and DELETE', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { GET, PUT, DELETE } = await import('@/app/api/workspace/leads/[id]/route');

    const getRes = await GET(new NextRequest('http://localhost/api/workspace/leads/not-a-uuid'), ctx('not-a-uuid'));
    const putRes = await PUT(
      new NextRequest('http://localhost/api/workspace/leads/not-a-uuid', {
        method: 'PUT',
        body: JSON.stringify({ status: 'contacted' }),
      }),
      ctx('not-a-uuid'),
    );
    const delRes = await DELETE(
      new NextRequest('http://localhost/api/workspace/leads/not-a-uuid', { method: 'DELETE' }),
      ctx('not-a-uuid'),
    );

    expect(getRes.status).toBe(403);
    expect(putRes.status).toBe(403);
    expect(delRes.status).toBe(403);
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(recordAdminActivityMock).not.toHaveBeenCalled();
    expectNoErrorLog();
  });
});
