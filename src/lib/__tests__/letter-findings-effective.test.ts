import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/db-encryption', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db-encryption')>()),
  decryptCreditAccountData: (data: unknown) => data,
  decryptNegativeItemData: (data: unknown) => data,
}));
vi.mock('@/lib/cross-bureau-loader', () => ({ loadItemCrossBureauFindings: vi.fn(async () => new Map()) }));
vi.mock('@/lib/item-timeline-loader', () => ({ loadTimelineFindings: vi.fn(async () => []) }));

const item = { id: 'n1', clientId: 'c1', creditReportId: 'r1', creditAccountId: 'a1', creditorName: 'MIDLAND', disposition: 'disputable' };
const account = {
  id: 'a1', clientId: 'c1', creditReportId: 'r1', bureau: 'experian', creditorName: 'MIDLAND', tradelineKey: null,
  accountStatus: 'collection', paymentStatus: null, balance: 500, pastDueAmount: null, monthlyPayment: null,
  dateOpened: new Date('2020-01-15T00:00:00Z'), dateReported: null, dateOfFirstDelinquency: new Date('2021-01-15T00:00:00Z'),
  dateOfLastPayment: null, remarks: null, paymentHistoryGrid: null,
};
const dofdCorrection = {
  id: 'k1', targetKind: 'credit_account', targetId: 'a1', field: 'date_of_first_delinquency', originalValue: '2021-01-15', correctedValue: '2019-05-01',
  reason: 'Parser misread', createdById: 'u1', createdAt: new Date('2026-12-01T00:00:00Z'), supersededAt: null,
};

/** Selects in call order: items, item corrections, linked accounts, account corrections, finding reviews. */
function arrange(accountCorrections: unknown[]) {
  dbMock.select
    .mockReturnValueOnce(queryChain([item]))
    .mockReturnValueOnce(queryChain([]))
    .mockReturnValueOnce(queryChain([account]))
    .mockReturnValueOnce(queryChain(accountCorrections))
    .mockReturnValueOnce(queryChain([]));
}

describe('collectItemFindings', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('runs the single-tradeline checks on the parsed values when nothing is corrected', async () => {
    arrange([]);
    const { collectItemFindings } = await import('@/lib/letter-findings');
    await expect(collectItemFindings('c1', ['n1'])).resolves.toEqual([]);
  });

  it('runs the single-tradeline checks on the staff-corrected values', async () => {
    arrange([dofdCorrection]);
    const { collectItemFindings } = await import('@/lib/letter-findings');
    const findings = await collectItemFindings('c1', ['n1']);
    expect(findings).toEqual([expect.objectContaining({ itemId: 'n1', bureau: 'experian', tier: 'objective', reasonCode: 'wrong_dates' })]);
    expect(findings[0].text).toContain('earlier than the date the account was opened');
  });
});
