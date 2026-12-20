import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { encryptDisputeData, encryptNegativeItemData } from '@/lib/db-encryption';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: vi.fn() }));

const deletedAt = new Date();
const dispute = (creditorName: string | null) => ({
  id: 'dispute-1', clientId: 'client-1', bureau: 'experian', round: 1, outcome: 'deleted',
  creditorName, responseReceivedAt: deletedAt, updatedAt: deletedAt, createdAt: deletedAt,
});

describe('GET /api/workspace/results creditor_name', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
  });

  async function recentWinCreditor(row: Record<string, unknown>) {
    // Score history and the all-disputes query find nothing; only the deleted-disputes join returns the row.
    dbMock.select.mockImplementation(() => queryChain([]));
    dbMock.select.mockReturnValueOnce({ from: () => ({ leftJoin: () => ({ leftJoin: () => ({ where: () => ({ orderBy: async () => [row] }) }) }) }) });
    const { GET } = await import('@/app/api/workspace/results/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/results?range=all'));
    expect(response.status).toBe(200);
    return (await response.json()).recent_wins[0].creditor_name;
  }

  it('decrypts the negative item creditor name instead of returning ciphertext', async () => {
    const item = encryptNegativeItemData({ id: 'item-1', creditorName: 'Example Bank', itemType: 'collection', amount: 100 });
    expect(item.creditorName).not.toBe('Example Bank');
    expect(await recentWinCreditor({ dispute: dispute(null), client: null, negativeItem: item })).toBe('Example Bank');
  });

  it('decrypts the dispute creditor name when there is no linked item', async () => {
    const encrypted = encryptDisputeData({ creditorName: 'Midland Funding' }).creditorName as string;
    expect(encrypted).not.toBe('Midland Funding');
    expect(await recentWinCreditor({ dispute: dispute(encrypted), client: null, negativeItem: null })).toBe('Midland Funding');
  });
});
