// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/report-view/effective-items', () => ({ withLiveCorrections: vi.fn(async (_kind: string, rows: unknown[]) => rows) }));

import { loadTimelineFindings } from '@/lib/item-timeline-loader';

const whereSql = (chain: ReturnType<typeof queryChain>) => new PgDialect().sqlToQuery(chain.where.mock.calls[0][0] as never);

describe('loadTimelineFindings: which pulls it compares', () => {
  beforeEach(() => vi.resetAllMocks());

  it('compares a stamped report with the same engagement AND the client\'s legacy reports with no engagement', async () => {
    const anchor = queryChain([{ serviceEngagementId: 'eng-1' }]);
    const pulls = queryChain([]);
    dbMock.select.mockReturnValueOnce(anchor).mockReturnValueOnce(pulls);
    await loadTimelineFindings('c1', 'rep-new');
    const query = whereSql(pulls);
    expect(query.sql).toContain('"service_engagement_id" =');
    expect(query.sql).toContain('"service_engagement_id" is null');
    expect(query.sql).toContain(' or ');
    expect(query.params).toContain('eng-1');
  });

  it('keeps an unstamped anchor to unstamped reports only', async () => {
    const anchor = queryChain([{ serviceEngagementId: null }]);
    const pulls = queryChain([]);
    dbMock.select.mockReturnValueOnce(anchor).mockReturnValueOnce(pulls);
    await loadTimelineFindings('c1', 'rep-old');
    const query = whereSql(pulls);
    expect(query.sql).toContain('"service_engagement_id" is null');
    expect(query.sql).not.toContain(' or ');
  });
});
