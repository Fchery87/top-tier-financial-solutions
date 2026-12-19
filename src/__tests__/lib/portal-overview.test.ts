// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

// Record every condition instead of building SQL, so the test can prove each query is scoped to the session's client.
const conditions = vi.hoisted(() => ({ eq: [] as Array<[string, unknown]> }));
vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  const passthrough = (...args: unknown[]) => ({ args });
  return {
    ...actual,
    eq: (column: { name: string }, value: unknown) => {
      conditions.eq.push([column.name, value]);
      return { eq: [column.name, value] };
    },
    and: passthrough, or: passthrough, lte: passthrough, desc: passthrough, asc: passthrough,
    sql: Object.assign(() => ({ sql: true }), { raw: () => ({ sql: true }) }),
  };
});

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/compliance-gate-sync', () => ({ syncComplianceGate: vi.fn(async () => []) }));
vi.mock('@/lib/audit-report-release', () => ({ releasedScoreCutoff: vi.fn(async () => null) }));
vi.mock('@/lib/client-visible-scores', () => ({ excludeManualScores: () => ({}) }));
const storeMock = vi.hoisted(() => ({ listChecklistDocuments: vi.fn(async () => []), listClientDocuments: vi.fn(async () => []) }));
vi.mock('@/lib/client-documents/store', () => storeMock);

const now = new Date('2026-12-15T12:00:00.000Z');

describe('loadPortalOverview (server loader for /portal)', () => {
  beforeEach(() => {
    conditions.eq.length = 0;
    dbMock.select.mockReset();
  });

  it('returns the no-client state, and reads nothing else, for a user with no client record', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const { loadPortalOverview } = await import('@/lib/portal/overview');

    expect(await loadPortalOverview('user-1', now)).toEqual({ has_client: false });
    expect(dbMock.select).toHaveBeenCalledTimes(1);
    expect(conditions.eq).toEqual([['user_id', 'user-1']]);
  });

  it("scopes every client-owned query to the session user's own client id and never another", async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }]));
    dbMock.select.mockReturnValue(queryChain([]));
    const { loadPortalOverview } = await import('@/lib/portal/overview');

    const overview = await loadPortalOverview('user-1', now);

    expect(overview).toMatchObject({ has_client: true, engagement: null, agreement: null, documents: [], disputes: [], tasks: [] });
    const ownerConditions = conditions.eq.filter(([column]) => column === 'client_id' || column === 'user_id');
    expect(ownerConditions.length).toBeGreaterThanOrEqual(8);
    for (const [column, value] of ownerConditions) {
      expect(value).toBe(column === 'user_id' ? 'user-1' : 'client-1');
    }
    expect(storeMock.listClientDocuments).toHaveBeenCalledWith('client-1');
  });

  it('works for an invited client whose engagement lives only in service_engagements', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }]));
    dbMock.select.mockReturnValue(queryChain([]));
    // loadPortalEngagement is the second query issued.
    dbMock.select.mockReturnValueOnce(queryChain([{
      id: 'eng-1', serviceType: 'credit_restoration', status: 'active', lifecycleStage: 'agreement_sent',
      openedAt: now, closedAt: null, closureReason: null,
    }]));
    const { loadPortalOverview } = await import('@/lib/portal/overview');

    const overview = await loadPortalOverview('user-1', now);

    expect(overview).toMatchObject({
      has_client: true,
      engagement: { id: 'eng-1', service_type: 'credit_restoration', status: 'active', lifecycle_stage: 'agreement_sent', opened_at: now.toISOString() },
    });
  });
});

describe('loadPortalAgreementSummary', () => {
  beforeEach(() => dbMock.select.mockReset());

  it('reports an open Cancellation Window for a signed agreement before its stored deadline', async () => {
    const signed = { id: 'agr-1', status: 'signed', signedAt: now, cancellationDeadline: new Date('2026-12-18T12:00:00.000Z'), cancelledAt: null };
    dbMock.select.mockReturnValueOnce(queryChain([signed])).mockReturnValueOnce(queryChain([signed]));
    const { loadPortalAgreementSummary } = await import('@/lib/portal/overview');

    const summary = await loadPortalAgreementSummary('client-1', now);
    expect(summary).toMatchObject({ id: 'agr-1', status: 'signed', cancellation_window: 'open' });
    expect(summary?.open_cancellation).toMatchObject({ id: 'agr-1' });
    expect(summary?.cancellation_deadline_label).toMatch(/ SST \(\d{1,2}:\d{2} [AP]M ET( the next day)?\)$/);
  });

  it('still offers cancelling an earlier signed agreement inside its window when a newer one is pending', async () => {
    const pending = { id: 'agr-2', status: 'pending', signedAt: null, cancellationDeadline: null, cancelledAt: null };
    const signed = { id: 'agr-1', status: 'signed', signedAt: now, cancellationDeadline: new Date('2026-12-18T12:00:00.000Z'), cancelledAt: null };
    dbMock.select.mockReturnValueOnce(queryChain([pending])).mockReturnValueOnce(queryChain([signed]));
    const { loadPortalAgreementSummary } = await import('@/lib/portal/overview');

    const summary = await loadPortalAgreementSummary('client-1', now);
    expect(summary).toMatchObject({ id: 'agr-2', status: 'pending', cancellation_window: 'not_applicable' });
    expect(summary?.open_cancellation).toMatchObject({ id: 'agr-1' });
  });

  it('shows no open cancellation once the window has closed', async () => {
    const signed = { id: 'agr-1', status: 'signed', signedAt: new Date('2026-11-02T15:00:00.000Z'), cancellationDeadline: new Date('2026-11-05T15:00:00.000Z'), cancelledAt: null };
    dbMock.select.mockReturnValueOnce(queryChain([signed])).mockReturnValueOnce(queryChain([signed]));
    const { loadPortalAgreementSummary } = await import('@/lib/portal/overview');

    const summary = await loadPortalAgreementSummary('client-1', now);
    expect(summary).toMatchObject({ cancellation_window: 'closed', open_cancellation: null });
  });
});
