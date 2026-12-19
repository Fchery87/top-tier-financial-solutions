// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

vi.mock('@/db/client', () => ({ db: {} }));

import { PROCESSING_STALE_MS, claimReportForProcessing } from '@/lib/credit-report-claim';

const now = new Date('2026-12-18T12:00:00Z');

describe('claimReportForProcessing', () => {
  it('claims with the start time and reports success when a row came back', async () => {
    const update = queryChain([{ id: 'r1' }]);
    await expect(claimReportForProcessing({ update: () => update } as never, 'r1', now)).resolves.toBe(true);
    expect(update.set).toHaveBeenCalledWith({ parseStatus: 'processing', parseStartedAt: now });
  });

  it('reports failure when nothing came back (another parse holds it)', async () => {
    await expect(claimReportForProcessing({ update: () => queryChain([]) } as never, 'r1', now)).resolves.toBe(false);
  });

  it('only matches a report that is not processing, has no start time, or started over 30 minutes ago', async () => {
    const update = queryChain([{ id: 'r1' }]);
    await claimReportForProcessing({ update: () => update } as never, 'r1', now);
    const query = new PgDialect().sqlToQuery(update.where.mock.calls[0][0] as never);
    expect(query.sql).toContain('is distinct from \'processing\'');
    expect(query.sql).toContain('"parse_started_at" is null');
    expect(query.sql).toContain('"parse_started_at" <');
    expect(PROCESSING_STALE_MS).toBe(30 * 60 * 1000);
    const staleBefore = query.params.find((param) => param instanceof Date || (typeof param === 'string' && param.startsWith('2026-')));
    expect(new Date(staleBefore as string).toISOString()).toBe(new Date(now.getTime() - PROCESSING_STALE_MS).toISOString());
  });
});
