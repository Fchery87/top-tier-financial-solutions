import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
const feePlanMock = vi.hoisted(() => vi.fn());
const pricesMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/billing-facts', () => ({ loadFeePlan: feePlanMock }));
vi.mock('@/lib/client-fee-terms-store', () => ({ loadLockedPrices: pricesMock }));

const now = new Date('2024-06-01');
const input = { engagementId: 'e1', clientId: 'c1', actorUserId: 'u1', ipAddress: '1.2.3.4', now };
const account = {
  id: 'a1', bureau: 'experian', creditorName: 'MIDLAND', originalCreditor: null, accountNumber: '****1234', accountType: 'collection',
  accountStatus: 'collection', paymentStatus: null, dateOpened: new Date('2021-03-15'), balance: 100, tradelineKey: null,
};
const engagement = [{ id: 'e1', clientId: 'c1', serviceType: 'credit_restoration' }];
const candidateRows = [{ disputeId: 'd1', round: 1, bureau: 'experian', negativeItemId: 'n1', itemType: 'collection', creditAccountId: 'a1', sentAt: new Date('2024-01-15'), baselineReportId: 'r1' }];

/** Selects in call order: engagement, disputes, existing identities, then the candidate loader. */
function arrange(disputeRows: unknown[], extra: unknown[][] = []) {
  dbMock.select
    .mockReturnValueOnce(queryChain(engagement))
    .mockReturnValueOnce(queryChain(disputeRows))
    .mockReturnValueOnce(queryChain([]));
  for (const rows of extra) dbMock.select.mockReturnValueOnce(queryChain(rows));
}

describe('runBackfillDetection', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    feePlanMock.mockResolvedValue({ feeModel: 'pay_per_delete' });
    pricesMock.mockResolvedValue({ deletion: { collection: 15000, other: 10000 } });
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  });

  it('refuses an engagement that is not pay per delete', async () => {
    feePlanMock.mockResolvedValue({ feeModel: 'flat' });
    dbMock.select.mockReturnValueOnce(queryChain(engagement));
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'skipped', reason: 'not_pay_per_delete' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('refuses an engagement that belongs to another client', async () => {
    dbMock.select.mockReturnValueOnce(queryChain(engagement));
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection({ ...input, clientId: 'other' })).resolves.toEqual({ result: 'skipped', reason: 'engagement_not_found' });
  });

  it('skips a deleted dispute that has no response date', async () => {
    arrange([{ id: 'd1', responseReceivedAt: null }]);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 0, skipped: [{ disputeId: 'd1', reason: 'no_response_date' }] });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('creates a needs_review charge without proof when no approved report follows the response', async () => {
    // loader: candidate rows, baseline accounts, baseline report date; then newest covering reports (none).
    arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }], [candidateRows, [account], [{ reportDate: new Date('2024-01-01') }], []]);
    const insert = queryChain([{ id: 'x' }]);
    dbMock.insert.mockReturnValue(insert);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 1, skipped: [] });
    const writes = insert.values.mock.calls.map((call) => call[0]);
    expect(writes[0]).toMatchObject({ status: 'needs_review', proofKind: 'bureau_letter', proofReportId: null, amountCents: 15000, disputeId: 'd1' });
    expect(JSON.parse(writes[0].matchSignals)).toMatchObject({ reason: 'backfill_without_report', source: 'backfill' });
    expect(writes[1]).toMatchObject({ performedById: 'u1', ipAddress: '1.2.3.4' });
  });

  it('treats a report dated before the response as no confirming report', async () => {
    const older = [{ id: 'r2', bureau: 'combined', reportDate: new Date('2024-02-01') }];
    arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }], [candidateRows, [account], [{ reportDate: new Date('2024-01-01') }], older, [{ ...account, id: 'p1' }]]);
    dbMock.insert.mockReturnValue(queryChain([{ id: 'x' }]));
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toMatchObject({ created: 1 });
    expect(dbMock.insert.mock.results[0].value.values.mock.calls[0][0]).toMatchObject({ proofReportId: null });
  });

  it('does not create a charge when the confirming report still shows the item', async () => {
    const newer = [{ id: 'r2', bureau: 'combined', reportDate: new Date('2024-03-01') }];
    arrange(
      [{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }],
      [candidateRows, [account], [{ reportDate: new Date('2024-01-01') }], newer, [account], [{ id: 'r2', reportDate: new Date('2024-03-01') }]],
    );
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 0, skipped: [{ disputeId: 'd1', reason: 'still_present' }] });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('skips with fee_terms_not_locked instead of guessing a price', async () => {
    pricesMock.mockResolvedValue(null);
    arrange([{ id: 'd1', responseReceivedAt: new Date('2024-02-10') }], [candidateRows, [account], [{ reportDate: new Date('2024-01-01') }], []]);
    const { runBackfillDetection } = await import('@/lib/deletion-detection');
    await expect(runBackfillDetection(input)).resolves.toEqual({ result: 'ran', created: 0, skipped: [{ disputeId: 'd1', reason: 'fee_terms_not_locked' }] });
  });
});
