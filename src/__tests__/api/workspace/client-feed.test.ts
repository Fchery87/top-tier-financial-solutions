// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const loadMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/communications-feed-loader', () => ({ loadCommunicationsFeed: loadMock }));

import { GET } from '@/app/api/workspace/clients/[id]/feed/route';

const ctx = { params: Promise.resolve({ id: 'client-1' }) };
const get = (query = '') => GET(new NextRequest(`http://localhost/api/workspace/clients/client-1/feed${query}`), ctx);

beforeEach(() => {
  vi.resetAllMocks();
  requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
  loadMock.mockResolvedValue({ entries: [], nextBefore: null });
});

describe('GET client feed', () => {
  it('requires clients:read and reads nothing without it', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    expect((await get()).status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:read');
    expect(loadMock).not.toHaveBeenCalled();
  });

  it('scopes the load to the client in the URL with the default limit', async () => {
    const response = await get();
    expect(response.status).toBe(200);
    expect(loadMock).toHaveBeenCalledWith('client-1', { limit: 30, before: null, includeMessageText: true });
  });

  it('caps the limit at 50', async () => {
    await get('?limit=5000');
    expect(loadMock.mock.calls[0][1].limit).toBe(50);
  });

  it('rejects a bad limit or cursor with 400', async () => {
    for (const query of ['?limit=0', '?limit=abc', '?limit=1.5', '?before=yesterday', '?before=', '?before=2026-12-02T10:00:00.000Z|']) {
      expect((await get(query)).status).toBe(400);
    }
    expect(loadMock).not.toHaveBeenCalled();
  });

  it('passes a valid compound cursor', async () => {
    await get('?limit=10&before=2026-12-02T10:00:00.000Z|note:n1');
    expect(loadMock).toHaveBeenCalledWith('client-1', { limit: 10, before: { at: new Date('2026-12-02T10:00:00.000Z'), id: 'note:n1' }, includeMessageText: true });
  });

  it('leaves message text out without messages:read', async () => {
    requireCapabilityMock.mockImplementation(async (capability: string) => (capability === 'clients:read' ? { id: 'staff-1' } : null));
    await get();
    expect(loadMock.mock.calls[0][1].includeMessageText).toBe(false);
  });

  it('rejects a missing client id', async () => {
    const response = await GET(new NextRequest('http://localhost/x'), { params: Promise.resolve({ id: '' }) });
    expect(response.status).toBe(400);
    expect(loadMock).not.toHaveBeenCalled();
  });

  it('returns a generic 500 when loading fails', async () => {
    loadMock.mockRejectedValue(new Error('db password leaked'));
    const response = await get();
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain('leaked');
  });
});
