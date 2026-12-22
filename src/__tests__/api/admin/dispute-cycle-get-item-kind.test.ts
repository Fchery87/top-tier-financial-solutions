import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn().mockResolvedValue({ id: 'staff-1' }) }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
vi.mock('@/lib/next-round-store', () => ({
  loadDisputeCycle: vi.fn().mockResolvedValue({
    id: 'cy-1', status: 'draft', clientId: 'c-1', cycleNumber: 1, client: null,
    selection: [{ negativeItemId: 'q-1', itemKind: 'inquiry', itemId: 'q-1', bureaus: ['experian'], reasonCode: 'x', reasonText: 'y', evidenceDocumentIds: [] }],
  }),
}));

describe('GET /api/workspace/dispute-cycles/[id]', () => {
  it('returns each entry\'s item kind and item id', async () => {
    const { GET } = await import('@/app/api/workspace/dispute-cycles/[id]/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/dispute-cycles/cy-1'), { params: Promise.resolve({ id: 'cy-1' }) });

    expect((await response.json()).items[0]).toMatchObject({ itemKind: 'inquiry', itemId: 'q-1' });
  });
});
