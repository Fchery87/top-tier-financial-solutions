// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/report-view/effective-items', () => ({ withLiveCorrections: vi.fn(async (_kind: string, rows: unknown[]) => rows) }));

const findings = vi.hoisted(() => vi.fn((_input: { disputes: unknown[] }) => []));
vi.mock('@/lib/item-timeline', () => ({ findTimelineFindings: findings }));

import { loadTimelineFindings } from '@/lib/item-timeline-loader';

/** A whole envelope whose key is not available. */
const UNREADABLE = `v3:retired_key:${'c'.repeat(24)}:${'d'.repeat(32)}:${'e'.repeat(32)}`;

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

  it('leaves answers to company letters and CFPB complaints out of what a bureau verified', async () => {
    const pull = (id: string) => ({ id, bureau: 'experian', reportDate: new Date('2026-10-01'), createdAt: new Date('2026-10-01') });
    const dispute = (creditAccountId: string, recipient: object) => ({
      id: `d-${creditAccountId}`, negativeItemId: 'n1', priorDisputeId: null, bureau: 'experian', outcome: 'verified', responseReceivedAt: new Date('2026-11-01'), creditAccountId, escalationPath: 'bureau', ...recipient,
    });
    const letters = queryChain([
      dispute('bureau', {}),
      dispute('company', { escalationPath: 'creditor' }),
      dispute('cfpb', { policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }) }),
    ]);
    dbMock.select.mockReturnValueOnce(queryChain([{ serviceEngagementId: 'eng-1' }])).mockReturnValueOnce(queryChain([pull('r1'), pull('r2')]))
      .mockReturnValueOnce(queryChain([])).mockReturnValueOnce(letters);
    await loadTimelineFindings('c1', 'r2');
    expect(findings.mock.calls[0][0].disputes).toEqual([expect.objectContaining({ creditAccountId: 'bureau' })]);
    expect(dbMock.select.mock.calls[3][0]).toHaveProperty('policyDecision');
  });

  it('marks remarks that cannot be read instead of reading them as no remarks', async () => {
    const pull = (id: string) => ({ id, bureau: 'experian', reportDate: new Date('2026-10-01'), createdAt: new Date('2026-10-01') });
    dbMock.select.mockReturnValueOnce(queryChain([{ serviceEngagementId: 'eng-1' }])).mockReturnValueOnce(queryChain([pull('r1'), pull('r2')]))
      .mockReturnValueOnce(queryChain([{ id: 'a1', creditorName: 'Bank', remarks: UNREADABLE }, { id: 'a2', creditorName: 'Bank', remarks: null }]))
      .mockReturnValueOnce(queryChain([]));
    await loadTimelineFindings('c1', 'r2');
    const rows = (findings.mock.calls[0][0] as unknown as { rows: Array<Record<string, unknown>> }).rows;
    expect(rows[0]).toMatchObject({ remarks: null, remarksUnreadable: true });
    expect(rows[1].remarksUnreadable).toBeUndefined();
  });

  it('marks an account number that cannot be read instead of reading it as none shown', async () => {
    const pull = (id: string) => ({ id, bureau: 'experian', reportDate: new Date('2026-10-01'), createdAt: new Date('2026-10-01') });
    dbMock.select.mockReturnValueOnce(queryChain([{ serviceEngagementId: 'eng-1' }])).mockReturnValueOnce(queryChain([pull('r1'), pull('r2')]))
      .mockReturnValueOnce(queryChain([{ id: 'a1', creditorName: 'Bank', accountNumber: UNREADABLE }, { id: 'a2', creditorName: 'Bank', accountNumber: null }]))
      .mockReturnValueOnce(queryChain([]));
    await loadTimelineFindings('c1', 'r2');
    const rows = (findings.mock.calls[0][0] as unknown as { rows: Array<Record<string, unknown>> }).rows;
    expect(rows[0]).toMatchObject({ accountNumber: null, accountNumberUnreadable: true });
    expect(rows[1].accountNumberUnreadable).toBeUndefined();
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
