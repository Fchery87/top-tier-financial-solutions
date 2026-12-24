/** A company letter's `bureau` column is a placeholder: no bureau figure counts it. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'staff-1' })) }));

const sent = new Date('2026-12-01T00:00:00Z');
const rows = [
  { bureau: 'experian', outcome: 'verified', escalationPath: 'bureau', sentAt: sent, createdAt: sent, updatedAt: sent, responseReceivedAt: null, round: 1 },
  { bureau: 'experian', outcome: 'deleted', escalationPath: 'collector', sentAt: sent, createdAt: sent, updatedAt: sent, responseReceivedAt: null, round: 1 },
  { bureau: 'transunion', outcome: 'deleted', escalationPath: null, methodology: 'goodwill', sentAt: sent, createdAt: sent, updatedAt: sent, responseReceivedAt: null, round: 1 },
];

beforeEach(() => vi.clearAllMocks());

describe('per-bureau statistics', () => {
  it('leaves company letters out of the insight response patterns', async () => {
    dbMock.select.mockReturnValueOnce(queryChain(rows)).mockReturnValueOnce(queryChain([]));
    const { GET } = await import('@/app/api/workspace/disputes/insights/route');

    const body = await (await GET(new NextRequest('http://localhost/api/workspace/disputes/insights?range=all'))).json();

    expect(body.bureau_response_patterns).toEqual({ experian: { total: 1, avg_response_days: null, deleted_rate: 0, no_response_rate: 0 } });
  });

  it('leaves company letters out of the dashboard success by bureau', async () => {
    dbMock.select.mockImplementation((fields?: Record<string, unknown>) =>
      queryChain(fields && 'outcome' in fields ? rows : fields && 'count' in fields ? [{ count: 0 }] : []));
    const { GET } = await import('@/app/api/workspace/stats/route');

    const body = await (await GET()).json();

    expect(body.successByBureau).toEqual({
      transunion: { total: 0, deleted: 0, rate: 0 },
      experian: { total: 1, deleted: 0, rate: 0 },
      equifax: { total: 0, deleted: 0, rate: 0 },
    });
  });
});
