import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

const now = new Date('2024-03-01');
const report = (o: object = {}) => ({ id: 'r1', clientId: 'c1', parseStatus: 'completed', parserReviewStatus: 'needs_review', ...o });

describe('parser review store', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  });

  it('approves and writes an audit row with the actor and status change', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report()]));
    const update = queryChain(undefined);
    const insert = queryChain(undefined);
    dbMock.update.mockReturnValue(update);
    dbMock.insert.mockReturnValue(insert);
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toEqual({ result: 'updated', parserReviewStatus: 'approved' });
    expect(update.set).toHaveBeenCalledWith({ parserReviewStatus: 'approved' });
    expect(insert.values).toHaveBeenCalledTimes(1);
    const audit = insert.values.mock.calls[0][0];
    expect(audit).toMatchObject({ clientId: 'c1', action: 'parser_review_approved', performedById: 'u1' });
    expect(JSON.parse(audit.details)).toEqual({ credit_report_id: 'r1', from: 'needs_review', to: 'approved' });
  });

  it('refuses to approve a parse that did not complete', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parseStatus: 'failed' })]));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'rejected', status: 409 });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown report', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'reject', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'rejected', status: 404 });
  });

  it('moves detected charges citing the rejected report to needs_review with audit rows', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'approved' })]))
      .mockReturnValueOnce(queryChain([{ id: 'dc1', status: 'detected', matchSignals: JSON.stringify({ kind: 'gone' }) }, { id: 'dc2', status: 'needs_review', matchSignals: null }]));
    const update = queryChain(undefined);
    const insert = queryChain(undefined);
    dbMock.update.mockReturnValue(update);
    dbMock.insert.mockReturnValue(insert);
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'reject', actorUserId: 'u1', now })).resolves.toEqual({ result: 'updated', parserReviewStatus: 'rejected' });
    const sets = update.set.mock.calls.map((call) => call[0]);
    const chargeSet = sets.find((value) => value.status === 'needs_review');
    expect(chargeSet).toBeDefined();
    expect(JSON.parse(chargeSet.matchSignals)).toMatchObject({ kind: 'gone', reviewReason: 'proof_report_rejected' });
    expect(sets.filter((value) => value.status === 'needs_review')).toHaveLength(1);
    expect(sets).toContainEqual({ parserReviewStatus: 'rejected' });
    const actions = insert.values.mock.calls.map((call) => call[0].action);
    expect(actions).toEqual(expect.arrayContaining(['deletion_charge_needs_review', 'parser_review_rejected']));
  });

  it('refuses to reject a report that a verified or invoiced charge cites', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'approved' })]))
      .mockReturnValueOnce(queryChain([{ id: 'dc1', status: 'verified', matchSignals: null }]));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'reject', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'CHARGES_CONFIRMED' });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });
});
