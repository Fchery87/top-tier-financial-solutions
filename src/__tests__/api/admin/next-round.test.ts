import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { staffUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => ({ loadNextRound: vi.fn(), addToNextRound: vi.fn(), removeFromNextRound: vi.fn() }));

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/next-round-store', () => storeMock);

const ctx = { params: Promise.resolve({ id: 'client-1' }) };
const url = 'http://localhost/api/workspace/clients/client-1/next-round';
const request = (method: string, body?: unknown) => new NextRequest(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const addBody = { negative_item_id: 'n-1', bureaus: ['transunion', 'experian', 'equifax'], reason_code: 'not_mine', reason_text: 'Not my account', evidence_document_ids: ['doc-1'] };

describe('next-round route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(staffUser);
  });

  it('refuses users without the capability on every method', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { GET, POST, DELETE } = await import('@/app/api/workspace/clients/[id]/next-round/route');
    const calls: Array<[() => Promise<Response>, string]> = [
      [() => GET(request('GET'), ctx), 'disputes:read'],
      [() => POST(request('POST', addBody), ctx), 'disputes:write'],
      [() => DELETE(request('DELETE', { negative_item_id: 'n-1' }), ctx), 'disputes:write'],
    ];
    for (const [call, capability] of calls) {
      requireCapabilityMock.mockClear();
      expect((await call()).status).toBe(403);
      expect(requireCapabilityMock).toHaveBeenCalledWith(capability);
    }
    expect(storeMock.loadNextRound).not.toHaveBeenCalled();
    expect(storeMock.addToNextRound).not.toHaveBeenCalled();
    expect(storeMock.removeFromNextRound).not.toHaveBeenCalled();
  });

  it('returns the client\'s list', async () => {
    const list = { engagement_id: 'e1', cycle_id: 'cycle-1', cycle_number: 2, items: [], counts: { items: 0, letters: 0 } };
    storeMock.loadNextRound.mockResolvedValue(list);
    const { GET } = await import('@/app/api/workspace/clients/[id]/next-round/route');
    const response = await GET(request('GET'), ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(list);
    expect(storeMock.loadNextRound).toHaveBeenCalledWith('client-1', {});
  });

  it('scopes the list to a report\'s engagement with ?report_id=', async () => {
    const list = { engagement_id: 'e2', cycle_id: 'cycle-e2', cycle_number: 1, items: [], counts: { items: 0, letters: 0 } };
    storeMock.loadNextRound.mockResolvedValue(list);
    const { GET } = await import('@/app/api/workspace/clients/[id]/next-round/route');
    const response = await GET(new NextRequest(`${url}?report_id=r-e2`), ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(list);
    expect(storeMock.loadNextRound).toHaveBeenCalledWith('client-1', { reportId: 'r-e2' });
  });

  it('returns 404 for a report_id that is not the client\'s', async () => {
    storeMock.loadNextRound.mockResolvedValue({ result: 'rejected', status: 404, code: 'NOT_FOUND', error: 'Report not found' });
    const { GET } = await import('@/app/api/workspace/clients/[id]/next-round/route');
    const response = await GET(new NextRequest(`${url}?report_id=other`), ctx);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Report not found', code: 'NOT_FOUND' });
  });

  it('refuses a reason code that is not in the wizard list with 400 INVALID_VALUE', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/next-round/route');
    const response = await POST(request('POST', { ...addBody, reason_code: 'made_up' }), ctx);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Choose a reason from the list', code: 'INVALID_VALUE' });
    expect(storeMock.addToNextRound).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing reason', { ...addBody, reason_text: undefined }],
    ['an unknown bureau', { ...addBody, bureaus: ['innovis'] }],
    ['a camelCase body', { negativeItemId: 'n-1', bureaus: ['experian'], reasonCode: 'x', reasonText: 'x' }],
    ['an extra key', { ...addBody, cycle_id: 'other' }],
    ['no body', undefined],
  ])('returns 400 for %s', async (_label, body) => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/next-round/route');
    const response = await POST(request('POST', body), ctx);
    expect(response.status).toBe(400);
    expect(storeMock.addToNextRound).not.toHaveBeenCalled();
  });

  it('returns 409 with the refused bureaus passed through', async () => {
    const refused = [{ bureau: 'transunion', code: 'OPEN_DISPUTE' }];
    storeMock.addToNextRound.mockResolvedValue({ result: 'rejected', status: 409, code: 'OPEN_DISPUTE', error: 'This item already has an open dispute with that bureau', refused });
    const { POST } = await import('@/app/api/workspace/clients/[id]/next-round/route');
    const response = await POST(request('POST', { ...addBody, bureaus: ['transunion'] }), ctx);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'This item already has an open dispute with that bureau', code: 'OPEN_DISPUTE', refused });
  });

  it('returns 201 with added and refused for a partial add, passing the actor and snake_case fields mapped', async () => {
    storeMock.addToNextRound.mockResolvedValue({ result: 'added', cycleId: 'cycle-1', added: ['experian'], refused: [{ bureau: 'transunion', code: 'OPEN_DISPUTE' }, { bureau: 'equifax', code: 'NO_BUREAUS' }] });
    const { POST } = await import('@/app/api/workspace/clients/[id]/next-round/route');
    const response = await POST(request('POST', addBody), ctx);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ cycle_id: 'cycle-1', added: ['experian'], refused: [{ bureau: 'transunion', code: 'OPEN_DISPUTE' }, { bureau: 'equifax', code: 'NO_BUREAUS' }] });
    expect(storeMock.addToNextRound).toHaveBeenCalledWith({
      clientId: 'client-1', negativeItemId: 'n-1', bureaus: ['transunion', 'experian', 'equifax'], reasonCode: 'not_mine', reasonText: 'Not my account',
      evidenceDocumentIds: ['doc-1'], actorUserId: staffUser.id, now: expect.any(Date),
    });
  });

  it('defaults evidence to none', async () => {
    storeMock.addToNextRound.mockResolvedValue({ result: 'added', cycleId: 'cycle-1', added: ['experian'], refused: [] });
    const { POST } = await import('@/app/api/workspace/clients/[id]/next-round/route');
    await POST(request('POST', { ...addBody, evidence_document_ids: undefined }), ctx);
    expect(storeMock.addToNextRound).toHaveBeenCalledWith(expect.objectContaining({ evidenceDocumentIds: [] }));
  });

  it('returns a plain 500 when the store throws', async () => {
    storeMock.addToNextRound.mockRejectedValue(new Error('Adding to the next round failed'));
    const { POST } = await import('@/app/api/workspace/clients/[id]/next-round/route');
    const response = await POST(request('POST', addBody), ctx);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to add to the next round' });
  });

  it('removes an item or one bureau', async () => {
    storeMock.removeFromNextRound.mockResolvedValue({ result: 'removed', cycleId: 'cycle-1' });
    const { DELETE } = await import('@/app/api/workspace/clients/[id]/next-round/route');
    const whole = await DELETE(request('DELETE', { negative_item_id: 'n-1' }), ctx);
    expect(whole.status).toBe(200);
    expect(await whole.json()).toEqual({ cycle_id: 'cycle-1' });
    expect(storeMock.removeFromNextRound).toHaveBeenLastCalledWith({ clientId: 'client-1', negativeItemId: 'n-1', bureaus: null, actorUserId: staffUser.id, now: expect.any(Date) });
    await DELETE(request('DELETE', { negative_item_id: 'n-1', bureaus: ['experian'] }), ctx);
    expect(storeMock.removeFromNextRound).toHaveBeenLastCalledWith(expect.objectContaining({ bureaus: ['experian'] }));
  });

  it('passes an optional cycle id to the removal', async () => {
    storeMock.removeFromNextRound.mockResolvedValue({ result: 'removed', cycleId: 'cycle-9' });
    const { DELETE } = await import('@/app/api/workspace/clients/[id]/next-round/route');
    expect((await DELETE(request('DELETE', { negative_item_id: 'n-1', cycle_id: 'cycle-9' }), ctx)).status).toBe(200);
    expect(storeMock.removeFromNextRound).toHaveBeenLastCalledWith(expect.objectContaining({ cycleId: 'cycle-9' }));
  });

  it('validates the delete body and maps a missing entry to 404', async () => {
    const { DELETE } = await import('@/app/api/workspace/clients/[id]/next-round/route');
    expect((await DELETE(request('DELETE', { negative_item_id: 'n-1', bureaus: [] }), ctx)).status).toBe(400);
    expect((await DELETE(request('DELETE', { negative_item_id: 'n-1', extra: true }), ctx)).status).toBe(400);
    storeMock.removeFromNextRound.mockResolvedValue({ result: 'rejected', status: 404, code: 'NOT_FOUND', error: 'That item is not in the next round' });
    const response = await DELETE(request('DELETE', { negative_item_id: 'n-1' }), ctx);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'That item is not in the next round', code: 'NOT_FOUND' });
  });
});
