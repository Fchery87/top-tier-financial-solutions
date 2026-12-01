import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ update: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const requestHooksMock = vi.hoisted(() => ({ onAgreementCancelled: vi.fn(), onAgreementExpired: vi.fn(), onAgreementSigned: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock('@/lib/client-requests/hooks', () => requestHooksMock);

import { PUT } from '@/app/api/workspace/agreements/[id]/route';

const context = { params: Promise.resolve({ id: 'agr-1' }) };
const put = (body: unknown) => PUT(new NextRequest('http://localhost/api/workspace/agreements/agr-1', { method: 'PUT', body: JSON.stringify(body) }), context);

describe('PUT /api/workspace/agreements/[id] closes the signature request', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  it('cancels the request after an agreement is cancelled', async () => {
    const update = queryChain([{ clientId: 'client-1' }]);
    dbMock.update.mockReturnValue(update);
    const response = await put({ type: 'agreement', status: 'cancelled' });
    expect(response.status).toBe(200);
    expect(update.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' }));
    expect(requestHooksMock.onAgreementCancelled).toHaveBeenCalledWith('client-1', expect.any(Date));
    expect(requestHooksMock.onAgreementExpired).not.toHaveBeenCalled();
  });

  it('closes the request when staff mark an agreement expired', async () => {
    dbMock.update.mockReturnValue(queryChain([{ clientId: 'client-1' }]));
    await put({ type: 'agreement', status: 'expired' });
    expect(requestHooksMock.onAgreementExpired).toHaveBeenCalledWith('client-1', expect.any(Date));
  });

  it('fulfils the signature request, credited to staff, when staff mark an agreement signed', async () => {
    dbMock.update.mockReturnValue(queryChain([{ clientId: 'client-1' }]));
    const response = await put({ type: 'agreement', status: 'signed' });
    expect(response.status).toBe(200);
    expect(requestHooksMock.onAgreementSigned).toHaveBeenCalledWith('client-1', expect.any(Date), 'staff');
    expect(requestHooksMock.onAgreementCancelled).not.toHaveBeenCalled();
  });

  it.each(['bogus', 'SIGNED', 42, ['signed'], { status: 'signed' }])('rejects the status %j before writing', async (status) => {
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

  it('does nothing for other statuses or an unknown agreement', async () => {
    dbMock.update.mockReturnValue(queryChain([{ clientId: 'client-1' }]));
    await put({ type: 'agreement', status: 'pending' });
    dbMock.update.mockReturnValue(queryChain([]));
    await put({ type: 'agreement', status: 'cancelled' });
    expect(requestHooksMock.onAgreementCancelled).not.toHaveBeenCalled();
    expect(requestHooksMock.onAgreementExpired).not.toHaveBeenCalled();
    expect(requestHooksMock.onAgreementSigned).not.toHaveBeenCalled();
  });
});
