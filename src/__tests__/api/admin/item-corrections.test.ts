import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { staffUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => ({ saveCorrection: vi.fn(), addManualItem: vi.fn(), setDisposition: vi.fn(), loadCorrections: vi.fn() }));

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/report-view/corrections-store', () => storeMock);

const ctx = { params: Promise.resolve({ id: 'client-1' }) };
const itemCtx = { params: Promise.resolve({ id: 'client-1', itemId: 'item-1' }) };
const post = (path: string, body: unknown) => new NextRequest(`http://localhost/api/workspace/clients/client-1/${path}`, { method: 'POST', body: JSON.stringify(body) });

const correction = { creditReportId: 'r-1', targetKind: 'credit_account', targetId: 'a-1', field: 'creditor_name', value: 'Midland Funding', reason: 'Parser misread' };
const manual = { creditReportId: 'r-1', creditorName: 'Portfolio Recovery', itemType: 'collection', onTransunion: false, onExperian: true, onEquifax: false, reason: 'Visible on page 7' };

describe('item corrections routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(staffUser);
  });

  it('refuses a user without disputes:write on all three write routes', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST: saveRoute } = await import('@/app/api/workspace/clients/[id]/corrections/route');
    const { POST: itemRoute } = await import('@/app/api/workspace/clients/[id]/negative-items/route');
    const { POST: dispositionRoute } = await import('@/app/api/workspace/clients/[id]/negative-items/[itemId]/disposition/route');
    const { GET } = await import('@/app/api/workspace/clients/[id]/corrections/route');
    const calls: Array<[string, () => Promise<Response>, string]> = [
      ['save', () => saveRoute(post('corrections', correction), ctx), 'disputes:write'],
      ['manual item', () => itemRoute(post('negative-items', manual), ctx), 'disputes:write'],
      ['disposition', () => dispositionRoute(post('negative-items/item-1/disposition', { disposition: 'disputable' }), itemCtx), 'disputes:write'],
      ['list', () => GET(new NextRequest('http://localhost/api/workspace/clients/client-1/corrections?creditReportId=r-1'), ctx), 'disputes:read'],
    ];
    for (const [, call, capability] of calls) {
      requireCapabilityMock.mockClear();
      expect((await call()).status).toBe(403);
      expect(requireCapabilityMock).toHaveBeenCalledTimes(1);
      expect(requireCapabilityMock).toHaveBeenCalledWith(capability);
    }
    expect(storeMock.saveCorrection).not.toHaveBeenCalled();
    expect(storeMock.addManualItem).not.toHaveBeenCalled();
    expect(storeMock.setDisposition).not.toHaveBeenCalled();
  });

  it('reads corrections under disputes:read, scoped to the client', async () => {
    storeMock.loadCorrections.mockResolvedValue([{ id: 'k1' }]);
    const { GET } = await import('@/app/api/workspace/clients/[id]/corrections/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/clients/client-1/corrections?creditReportId=r-1'), ctx);
    expect(response.status).toBe(200);
    expect(requireCapabilityMock).toHaveBeenCalledWith('disputes:read');
    expect(storeMock.loadCorrections).toHaveBeenCalledWith('client-1', 'r-1');
  });

  it('masks account numbers in listed corrections and leaves other fields unchanged', async () => {
    const createdAt = new Date('2026-11-01T00:00:00Z');
    const other = { id: 'k2', clientId: 'client-1', creditReportId: 'r-1', targetKind: 'credit_account', targetId: 'a-1', field: 'creditor_name', originalValue: 'Midlnd', correctedValue: 'Midland Funding', reason: 'Parser misread', createdById: 'staff-1', createdAt };
    storeMock.loadCorrections.mockResolvedValue([
      { ...other, id: 'k1', field: 'account_number', originalValue: '4111222233334444', correctedValue: '5555666677778888', reason: 'Wrong number' },
      other,
    ]);
    const { GET } = await import('@/app/api/workspace/clients/[id]/corrections/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/clients/client-1/corrections?creditReportId=r-1'), ctx);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain('4111222233334444');
    expect(text).not.toContain('5555666677778888');
    const { corrections } = JSON.parse(text);
    expect(corrections[0]).toEqual({ ...other, id: 'k1', field: 'account_number', originalValue: '****4444', correctedValue: '****8888', reason: 'Wrong number', createdAt: createdAt.toISOString() });
    expect(corrections[1]).toEqual({ ...other, createdAt: createdAt.toISOString() });
  });

  it('saves a correction, returns 201 with the id and passes the actor', async () => {
    storeMock.saveCorrection.mockResolvedValue({ result: 'saved', id: 'k-1' });
    const { POST } = await import('@/app/api/workspace/clients/[id]/corrections/route');
    const response = await POST(post('corrections', correction), ctx);
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ id: 'k-1' });
    expect(storeMock.saveCorrection).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'client-1', actorUserId: 'staff-1', field: 'creditor_name', value: 'Midland Funding' }));
  });

  it.each([
    [409, 'NO_CHANGE'],
    [400, 'INVALID_VALUE'],
    [404, 'NOT_FOUND'],
  ])('maps a store refusal %i %s to its status and code', async (status, code) => {
    storeMock.saveCorrection.mockResolvedValue({ result: 'rejected', status, code, error: 'nope' });
    const { POST } = await import('@/app/api/workspace/clients/[id]/corrections/route');
    const response = await POST(post('corrections', correction), ctx);
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ error: 'nope', code });
  });

  it('rejects a malformed correction body without calling the store', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/corrections/route');
    expect((await POST(post('corrections', { ...correction, targetKind: 'dispute' }), ctx)).status).toBe(400);
    expect(storeMock.saveCorrection).not.toHaveBeenCalled();
  });

  it('rejects an unknown key on every write body', async () => {
    const { POST: saveRoute } = await import('@/app/api/workspace/clients/[id]/corrections/route');
    const { POST: itemRoute } = await import('@/app/api/workspace/clients/[id]/negative-items/route');
    const { POST: dispositionRoute } = await import('@/app/api/workspace/clients/[id]/negative-items/[itemId]/disposition/route');
    expect((await saveRoute(post('corrections', { ...correction, clientId: 'other' }), ctx)).status).toBe(400);
    expect((await itemRoute(post('negative-items', { ...manual, source: 'parsed' }), ctx)).status).toBe(400);
    expect((await dispositionRoute(post('negative-items/item-1/disposition', { disposition: 'disputable', extra: 1 }), itemCtx)).status).toBe(400);
    expect(storeMock.saveCorrection).not.toHaveBeenCalled();
    expect(storeMock.addManualItem).not.toHaveBeenCalled();
    expect(storeMock.setDisposition).not.toHaveBeenCalled();
  });

  it('adds a manual item and returns 201', async () => {
    storeMock.addManualItem.mockResolvedValue({ result: 'created', id: 'n-1' });
    const { POST } = await import('@/app/api/workspace/clients/[id]/negative-items/route');
    const response = await POST(post('negative-items', manual), ctx);
    expect(response.status).toBe(201);
    expect(storeMock.addManualItem).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'client-1', actorUserId: 'staff-1', creditorName: 'Portfolio Recovery' }));
  });

  it('rejects a manual item without bureaus and does not call the store', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/negative-items/route');
    const response = await POST(post('negative-items', { ...manual, onExperian: false }), ctx);
    expect(response.status).toBe(400);
    expect(storeMock.addManualItem).not.toHaveBeenCalled();
  });

  it('rejects not_disputing without a reason and does not call the store', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/negative-items/[itemId]/disposition/route');
    const response = await POST(post('negative-items/item-1/disposition', { disposition: 'not_disputing' }), itemCtx);
    expect(response.status).toBe(400);
    expect(storeMock.setDisposition).not.toHaveBeenCalled();
  });

  it('sets a disposition and maps a store refusal', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/negative-items/[itemId]/disposition/route');
    storeMock.setDisposition.mockResolvedValueOnce({ result: 'updated' });
    const ok = await POST(post('negative-items/item-1/disposition', { disposition: 'not_disputing', reason: 'Client is paying this account' }), itemCtx);
    expect(ok.status).toBe(200);
    expect(storeMock.setDisposition).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'client-1', negativeItemId: 'item-1', disposition: 'not_disputing', reason: 'Client is paying this account', actorUserId: 'staff-1' }));
    storeMock.setDisposition.mockResolvedValueOnce({ result: 'rejected', status: 404, code: 'NOT_FOUND', error: 'Item not found' });
    expect((await POST(post('negative-items/item-1/disposition', { disposition: 'disputable' }), itemCtx)).status).toBe(404);
  });
});
