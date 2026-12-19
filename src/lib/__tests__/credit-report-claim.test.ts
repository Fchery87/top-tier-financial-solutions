// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

vi.mock('@/db/client', () => ({ db: {} }));

import { PROCESSING_STALE_MS, claimReportForProcessing, isParseLockFresh } from '@/lib/credit-report-claim';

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

  it('uses parse_started_at as the lock whatever parse_status says: matches only a null or over-30-minute-old start time', async () => {
    const update = queryChain([{ id: 'r1' }]);
    await claimReportForProcessing({ update: () => update } as never, 'r1', now);
    const query = new PgDialect().sqlToQuery(update.where.mock.calls[0][0] as never);
    // 'completed' is written before the pipeline finishes, so the status must not decide.
    expect(query.sql).not.toContain('parse_status');
    expect(query.sql).toContain('"parse_started_at" is null');
    expect(query.sql).toContain('"parse_started_at" <');
    expect(PROCESSING_STALE_MS).toBe(30 * 60 * 1000);
    const staleBefore = query.params.find((param) => param instanceof Date || (typeof param === 'string' && param.startsWith('2026-')));
    expect(new Date(staleBefore as string).toISOString()).toBe(new Date(now.getTime() - PROCESSING_STALE_MS).toISOString());
  });
});

describe('claimReportForProcessing: reserving the live file hash', () => {
  it('moves a rejected report back to needs_review in the claim itself, so the unique index decides before any row is touched', async () => {
    const update = queryChain([{ id: 'r1' }]);
    await claimReportForProcessing({ update: () => update } as never, 'r1', now, { reserveFileHash: true });
    const set = update.set.mock.calls[0][0];
    expect(set).toMatchObject({ parseStatus: 'processing', parseStartedAt: now });
    const query = new PgDialect().sqlToQuery(set.parserReviewStatus);
    expect(query.sql).toBe(`case when "credit_reports"."parser_review_status" = 'rejected' then 'needs_review' else "credit_reports"."parser_review_status" end`);
  });

  it('leaves the review status alone unless asked', async () => {
    const update = queryChain([{ id: 'r1' }]);
    await claimReportForProcessing({ update: () => update } as never, 'r1', now);
    expect(update.set.mock.calls[0][0]).not.toHaveProperty('parserReviewStatus');
  });
});

describe('isParseLockFresh', () => {
  it('is fresh under 30 minutes, stale at or over the window, and absent without a start time', () => {
    expect(isParseLockFresh(new Date(now.getTime() - 60_000), now)).toBe(true);
    expect(isParseLockFresh(new Date(now.getTime() - PROCESSING_STALE_MS - 1), now)).toBe(false);
    expect(isParseLockFresh(null, now)).toBe(false);
  });
});
