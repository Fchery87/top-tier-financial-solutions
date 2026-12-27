import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { accountRow, correction, negativeRow } from './bureau-grid-fixtures';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const loaders = vi.hoisted(() => ({
  loadCorrections: vi.fn(),
  loadComparableTradelines: vi.fn(),
  loadTimelineFindings: vi.fn(),
  loadClientResidenceState: vi.fn(),
}));
const round = vi.hoisted(() => ({ roundEngagementFor: vi.fn(), loadDraftCycle: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/next-round-store', () => round);
vi.mock('@/lib/report-view/corrections-store', () => ({ loadCorrections: loaders.loadCorrections }));
vi.mock('@/lib/cross-bureau-loader', () => ({ loadComparableTradelines: loaders.loadComparableTradelines }));
vi.mock('@/lib/item-timeline-loader', () => ({ loadTimelineFindings: loaders.loadTimelineFindings }));
vi.mock('@/lib/letter-consumer-identity', () => ({ loadClientResidenceState: loaders.loadClientResidenceState }));
// Stand-in for the real helpers: a stored 'enc:' marker decrypts to plaintext.
const unwrap = (data: Record<string, unknown>) => ({ ...data, creditorName: typeof data.creditorName === 'string' ? data.creditorName.replace(/^enc:/, '') : data.creditorName });
vi.mock('@/lib/db-encryption', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db-encryption')>()),
  decryptCreditAccountData: unwrap,
  decryptNegativeItemData: unwrap,
}));

describe('loadBureauGrid', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    loaders.loadCorrections.mockResolvedValue([]);
    loaders.loadComparableTradelines.mockResolvedValue([]);
    loaders.loadTimelineFindings.mockResolvedValue([]);
    loaders.loadClientResidenceState.mockResolvedValue(null);
    round.roundEngagementFor.mockResolvedValue(null);
    round.loadDraftCycle.mockResolvedValue(null);
  });

  it('returns null when the report is not the client\'s', async () => {
    const report = queryChain([]);
    dbMock.select.mockReturnValueOnce(report);
    const { loadBureauGrid } = await import('@/lib/report-view/bureau-grid');
    expect(await loadBureauGrid('c-1', 'r-other')).toBeNull();
    // The report is read by id AND client, so another client's report is not found.
    const where = new PgDialect().sqlToQuery(report.where.mock.calls[0][0] as SQL);
    expect(where.sql).toContain('"credit_reports"."client_id" = $');
    expect(where.params).toEqual(expect.arrayContaining(['r-other', 'c-1']));
    expect(loaders.loadCorrections).not.toHaveBeenCalled();
  });

  it('decrypts, applies corrections, takes the newest outcome, and attaches findings, charges and suggestions', async () => {
    const tu = accountRow({ id: 'a-tu', creditorName: 'enc:MIDLND', accountStatus: 'paid', balance: 50000, dateReported: new Date('2026-11-01T00:00:00Z') });
    const ex = accountRow({ id: 'a-ex', bureau: 'experian', creditorName: 'enc:MIDLND', accountStatus: 'paid', balance: 60000, dateReported: new Date('2026-11-01T00:00:00Z') });
    const item = negativeRow({ id: 'n-1', creditAccountId: 'a-tu', creditorName: 'enc:MIDLND', onTransunion: true, amount: 50000 });
    loaders.loadCorrections.mockResolvedValue([correction({ targetKind: 'credit_account', targetId: 'a-tu', field: 'creditor_name', originalValue: 'MIDLND', correctedValue: 'Midland Funding' })]);
    loaders.loadComparableTradelines.mockResolvedValue([tu, ex]);
    loaders.loadTimelineFindings.mockResolvedValue([{ kind: 'reaged', tier: 'interpretive', bureau: 'transunion', creditorName: 'MIDLND', accountIds: ['a-tu'], text: 'Re-aged' }]);
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'r-1' }]))
      .mockReturnValueOnce(queryChain([tu, ex]))
      .mockReturnValueOnce(queryChain([item]))
      .mockReturnValueOnce(queryChain([{ id: 'd-1', negativeItemId: 'n-1', bureau: 'transunion', round: 1, status: 'responded', outcome: 'verified' }]))
      .mockReturnValueOnce(queryChain([{ id: 'dc-1', negativeItemId: 'n-1', bureau: 'transunion', status: 'needs_review', amountCents: 7500 }]))
      .mockReturnValueOnce(queryChain([{ disputeId: 'd-1', outcome: 'deleted' }, { disputeId: 'd-1', outcome: 'verified' }]))
      .mockReturnValueOnce(queryChain([{ id: 'u-1', name: 'Dana Staff' }]));

    const { loadBureauGrid } = await import('@/lib/report-view/bureau-grid');
    const grid = await loadBureauGrid('c-1', 'r-1');

    expect(grid?.accounts).toHaveLength(1);
    const [row] = grid!.accounts;
    expect(row.creditorName).toBe('Midland Funding');
    expect(row.bureaus.experian?.values.creditor_name).toBe('MIDLND');
    expect(row.mismatchFields).toEqual(['balance']);
    expect(row.disputes).toEqual([{ id: 'd-1', negativeItemId: 'n-1', bureau: 'transunion', round: 1, status: 'responded', outcome: 'deleted' }]);
    expect(row.deletionCharges).toEqual([{ id: 'dc-1', bureau: 'transunion', status: 'needs_review', amountCents: 7500 }]);
    expect(row.corrections[0]).toMatchObject({ by: 'Dana Staff', targetId: 'a-tu' });
    expect(row.findings.map((finding) => finding.tier)).toEqual(['objective', 'interpretive']);
    expect(row.findings[0].text).toContain('TransUnion reports $500.00');
    // A balance on a paid account is the analysis' balance_discrepancy reason.
    expect(row.negativeItems[0].suggestedReasonCode).toBe('balance_discrepancy');
    expect(row.inNextRound).toEqual([]);
    expect(grid!.summary).toEqual({ negativesByBureau: { transunion: 1, experian: 0, equifax: 0 }, disputed: 1, deleted: 1, inNextRound: 0 });
  });

  it('leaves out the amount of a charge until staff choose the type that sets its price', async () => {
    const choices = (list: unknown) => JSON.stringify({ kind: 'gone', typeChoices: list });
    const two = choices([{ itemType: 'collection', amountCents: 7500 }, { itemType: 'charge_off', amountCents: 9000 }]);
    const charge = (id: string, status: string, matchSignals: string | null) => ({ id, negativeItemId: 'n-1', bureau: 'transunion', status, amountCents: 7500, matchSignals });
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'r-1' }]))
      .mockReturnValueOnce(queryChain([accountRow({ id: 'a-tu' })]))
      .mockReturnValueOnce(queryChain([negativeRow({ id: 'n-1', creditAccountId: 'a-tu', onTransunion: true })]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([
        charge('waiting', 'needs_review', two), charge('chosen', 'verified', two), charge('one-type', 'needs_review', '{"kind":"gone"}'),
        charge('none', 'needs_review', null), charge('unreadable', 'needs_review', choices('broken')),
      ]));

    const { loadBureauGrid } = await import('@/lib/report-view/bureau-grid');
    const { deletionCharges } = (await loadBureauGrid('c-1', 'r-1'))!.accounts[0];

    expect(Object.fromEntries(deletionCharges.map((row) => [row.id, row.amountCents]))).toEqual({ waiting: null, chosen: 7500, 'one-type': 7500, none: 7500, unreadable: 7500 });
    // The match evidence itself never reaches the page.
    expect(JSON.stringify(deletionCharges)).not.toContain('typeChoices');
  });

  it('marks items in the draft round of the engagement that adds from this report go into', async () => {
    const tu = accountRow({ id: 'a-tu' });
    const item = negativeRow({ id: 'n-1', creditAccountId: 'a-tu', onTransunion: true });
    round.roundEngagementFor.mockResolvedValue('e-1');
    round.loadDraftCycle.mockResolvedValue({
      id: 'cy-1',
      cycleNumber: 2,
      selection: [
        { negativeItemId: 'n-1', bureaus: ['transunion'], reasonCode: 'verification_required', reasonText: 'x', evidenceDocumentIds: [], addedById: 'u-1', addedAt: '2026-12-01T00:00:00.000Z' },
        { negativeItemId: 'n-other-report', bureaus: ['equifax'], reasonCode: 'verification_required', reasonText: 'x', evidenceDocumentIds: [], addedById: 'u-1', addedAt: '2026-12-01T00:00:00.000Z' },
      ],
    });
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'r-1', serviceEngagementId: 'e-report' }]))
      .mockReturnValueOnce(queryChain([tu]))
      .mockReturnValueOnce(queryChain([item]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([]));

    const { loadBureauGrid } = await import('@/lib/report-view/bureau-grid');
    const grid = await loadBureauGrid('c-1', 'r-1');

    expect(round.roundEngagementFor).toHaveBeenCalledWith(dbMock, 'c-1', 'e-report');
    expect(round.loadDraftCycle).toHaveBeenCalledWith('e-1');
    expect(grid!.accounts[0].inNextRound).toEqual([{ negativeItemId: 'n-1', bureaus: ['transunion'] }]);
    expect(grid!.summary.inNextRound).toBe(1);
  });
});
