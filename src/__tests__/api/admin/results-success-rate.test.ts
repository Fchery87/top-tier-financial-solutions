import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: vi.fn() }));

const url = 'http://localhost/api/workspace/results?range=all';

/** The deleted-disputes join finds nothing; the cohort query returns `cohort`. */
function arrange(cohort: Array<{ outcome: string | null }>) {
  dbMock.select.mockImplementation(() => queryChain(cohort));
  dbMock.select.mockReturnValueOnce({ from: () => ({ leftJoin: () => ({ leftJoin: () => ({ where: () => ({ orderBy: async () => [] }) }) }) }) });
}

describe('GET /api/workspace/results', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
  });

  it('enforces disputes:read', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { GET } = await import('@/app/api/workspace/results/route');
    const response = await GET(new NextRequest(url));
    expect(response.status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('disputes:read');
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('computes the rate as deletions among resolved disputes over resolved disputes, from the data alone', async () => {
    arrange([{ outcome: 'deleted' }, { outcome: 'deleted' }, { outcome: 'verified' }, { outcome: 'no_response' }, { outcome: 'pending' }, { outcome: null }]);
    const { GET } = await import('@/app/api/workspace/results/route');
    const body = await (await GET(new NextRequest(url))).json();
    // 2 deleted of 4 resolved; the pending and unanswered disputes are not in the denominator.
    expect(body.success_rate).toBe(50);
  });

  it('is exactly 100 when every resolved dispute was a deletion, never more', async () => {
    arrange([{ outcome: 'deleted' }, { outcome: 'deleted' }, { outcome: null }]);
    const { GET } = await import('@/app/api/workspace/results/route');
    expect((await (await GET(new NextRequest(url))).json()).success_rate).toBe(100);
  });

  it('is 0 for an empty cohort', async () => {
    arrange([]);
    const { GET } = await import('@/app/api/workspace/results/route');
    expect((await (await GET(new NextRequest(url))).json()).success_rate).toBe(0);
  });
});
