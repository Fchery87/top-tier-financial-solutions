import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), transaction: vi.fn() }));
const billing = vi.hoisted(() => vi.fn());
const release = vi.hoisted(() => vi.fn());
const log = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/post-import-billing', () => ({ runPostImportBilling: billing }));
vi.mock('@/lib/credit-report-claim', async original => ({ ...await original<typeof import('@/lib/credit-report-claim')>(), releaseReportClaim: release }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: log }));

import { finishPendingBilling, retryBillingWaitingOn } from '@/lib/billing-retry';

const waiting = (...ids: string[]) => queryChain(ids.map((id) => ({ id })));

const report = (id: string, held: boolean) => ({ id, parserReviewStatus: held ? 'needs_review' : 'approved', rawData: held ? '{"ingestionPending":true}' : '{}' });

beforeEach(() => {
  vi.resetAllMocks();
  dbMock.transaction.mockImplementation(async (run: (tx: typeof dbMock) => unknown) => run(dbMock));
  dbMock.insert.mockReturnValue(queryChain(undefined));
});

describe('retryBillingWaitingOn', () => {
  it('claims each pending report of the same client, runs its checks once and releases it', async () => {
    const list = waiting('p1');
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1' }])).mockReturnValueOnce(list);
    dbMock.update.mockReturnValue(queryChain([{ id: 'p1' }]));
    billing.mockResolvedValue(undefined);
    await retryBillingWaitingOn('b1');
    const where = new PgDialect().sqlToQuery(list.where.mock.calls[0][0] as SQL);
    expect(where.params).toEqual(['c1', 'completed', 'approved', 'Billing checks pending', 'b1']);
    expect(billing).toHaveBeenCalledExactlyOnceWith({ reportId: 'p1', now: expect.any(Date), claimedAt: expect.any(Date) });
    expect(release).toHaveBeenCalledWith('p1', billing.mock.calls[0][0].claimedAt, undefined);
  });

  it('leaves a report another run holds alone', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1' }])).mockReturnValueOnce(waiting('p1'));
    dbMock.update.mockReturnValue(queryChain([]));
    await retryBillingWaitingOn('b1');
    expect(billing).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('keeps a report pending when it still cannot finish, and carries on after a failure', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1' }])).mockReturnValueOnce(waiting('p1', 'p2'));
    dbMock.update.mockReturnValue(queryChain([{ id: 'x' }]));
    billing.mockRejectedValueOnce(new Error('db')).mockResolvedValueOnce('retry');
    await expect(retryBillingWaitingOn('b1')).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ level: 'error', resourceId: 'p1' }));
    expect(release).toHaveBeenCalledExactlyOnceWith('p2', expect.any(Date), 'retry');
  });

  it('never throws when the database is unavailable', async () => {
    dbMock.select.mockReturnValue(queryChain(Promise.reject(new Error('down'))));
    await expect(retryBillingWaitingOn('b1')).resolves.toBeUndefined();
  });

  const overlap = (...afterEachRun: boolean[]) => {
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1' }])).mockReturnValueOnce(waiting('p1'));
    for (const held of afterEachRun) dbMock.select.mockReturnValueOnce(queryChain([report('p1', false), report('b2', held)]));
    dbMock.update.mockReturnValue(queryChain([{ id: 'p1' }]));
  };

  it('runs again when the last held report was approved while this run held the claim', async () => {
    overlap(false);
    billing.mockResolvedValueOnce('retry').mockResolvedValueOnce(undefined);
    await retryBillingWaitingOn('b1');
    expect(billing).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenLastCalledWith('p1', expect.any(Date), undefined);
  });

  it('leaves it for an approval that is still reading its report in', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1' }])).mockReturnValueOnce(waiting('p1'))
      .mockReturnValueOnce(queryChain([report('p1', false), { ...report('b2', false), parseStatus: 'processing', parseError: 'Approval ingestion pending' }]));
    dbMock.update.mockReturnValue(queryChain([{ id: 'p1' }]));
    billing.mockResolvedValue('retry');
    await retryBillingWaitingOn('b1');
    expect(billing).toHaveBeenCalledTimes(1);
  });

  it('leaves it for the next approval while a report is held, and never loops', async () => {
    overlap(true);
    billing.mockResolvedValue('retry');
    await retryBillingWaitingOn('b1');
    expect(billing).toHaveBeenCalledTimes(1);
    billing.mockClear();
    overlap(false, false, false);
    await retryBillingWaitingOn('b1');
    expect(billing).toHaveBeenCalledTimes(3);
  });
});

describe('finishPendingBilling', () => {
  it('runs the checks once more when the report it waited on was approved meanwhile', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1' }])).mockReturnValueOnce(queryChain([report('p1', false), report('b1', false)]));
    dbMock.update.mockReturnValue(queryChain([{ id: 'p1' }]));
    billing.mockResolvedValue(undefined);
    await expect(finishPendingBilling('p1')).resolves.toBeUndefined();
    expect(billing).toHaveBeenCalledTimes(1);
  });

  it('stays pending while a report is still held, or when the checks fail again', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1' }])).mockReturnValueOnce(queryChain([report('p1', false), report('b1', true)]));
    await expect(finishPendingBilling('p1')).resolves.toBe('retry');
    expect(billing).not.toHaveBeenCalled();
    dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1' }])).mockReturnValueOnce(queryChain([report('p1', false)]));
    dbMock.update.mockReturnValue(queryChain([{ id: 'p1' }]));
    billing.mockRejectedValue(new Error('db'));
    await expect(finishPendingBilling('p1')).resolves.toBe('retry');
    expect(billing).toHaveBeenCalledTimes(1);
  });

  it('says finished, not pending, when another approval completed the checks first', async () => {
    const row = { parseStatus: 'completed', parserReviewStatus: 'approved', parseError: null, parseStartedAt: null };
    dbMock.update.mockReturnValue(queryChain([]));
    const arrange = (current: object) => dbMock.select.mockReturnValueOnce(queryChain([{ clientId: 'c1' }])).mockReturnValueOnce(queryChain([report('p1', false)])).mockReturnValueOnce(queryChain([current]));
    arrange(row);
    await expect(finishPendingBilling('p1')).resolves.toBeUndefined();
    arrange({ ...row, parseError: 'Billing checks pending', parseStartedAt: new Date() });
    await expect(finishPendingBilling('p1')).resolves.toBe('retry');
    expect(billing).not.toHaveBeenCalled();
  });
});
