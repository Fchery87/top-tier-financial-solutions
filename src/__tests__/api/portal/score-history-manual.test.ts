// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn(async () => ({ user: { id: 'u1' } })) } } }));
vi.mock('@/lib/audit-report-release', async (original) => ({ ...await original<typeof import('@/lib/audit-report-release')>(), releasedScoreCutoff: vi.fn(async () => new Date('2026-06-01T00:00:00Z')) }));

import { GET } from '@/app/api/portal/score-history/route';

describe('portal score history', () => {
  beforeEach(() => vi.resetAllMocks());

  it('filters manual_entry rows out of what clients see', async () => {
    const clientChain = queryChain([{ id: 'c1' }]);
    const historyChain = queryChain([]);
    dbMock.select.mockReturnValueOnce(clientChain).mockReturnValueOnce(historyChain);
    const { releasedScoreCutoff } = await import('@/lib/audit-report-release');
    vi.mocked(releasedScoreCutoff).mockResolvedValue(new Date('2026-06-01T00:00:00Z'));
    const { auth } = await import('@/lib/auth');
    vi.mocked(auth.api.getSession).mockResolvedValue({ user: { id: 'u1' } } as never);
    const response = await GET();
    expect(response.status).toBe(200);
    const where = historyChain.where.mock.calls[0][0];
    const query = new PgDialect().sqlToQuery(where);
    const { creditScoreHistory, auditReports } = await import('@/db/schema');
    expect(historyChain.from).not.toHaveBeenCalledWith(creditScoreHistory);
    expect(historyChain.from).toHaveBeenCalledWith(auditReports);
    expect(query.params).toContain('released');
  });
});
