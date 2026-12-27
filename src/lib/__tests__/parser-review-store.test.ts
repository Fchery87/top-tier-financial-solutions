import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

const now = new Date('2024-03-01');
const report = (o: object = {}) => ({ id: 'r1', clientId: 'c1', parseStatus: 'completed', parserReviewStatus: 'needs_review', ...o });

describe('parser review store', () => {
  it.each([
    ['processing', 'Approval ingestion pending', true],
    ['completed', 'Billing checks pending', false],
  ] as const)('resumes interrupted %s work under a new exclusive claim', async (parseStatus, parseError, transitioned) => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'approved', parseStatus, parseError, parseStartedAt: new Date(0) })]));
    const update = queryChain([{ id: 'r1' }]);
    dbMock.update.mockReturnValue(update);
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'updated', transitioned, changed: false, resumed: true });
    expect(update.set).toHaveBeenCalledWith(expect.objectContaining({ parseStartedAt: now }));
  });
  it('reprocesses a held re-parse after rejection even when an older analysis exists', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'rejected', rawData: '{"ingestionPending":true}' })]))
      .mockReturnValueOnce(queryChain([{ id: 'old-analysis' }]));
    dbMock.update.mockReturnValue(queryChain([{ id: 'r1' }]));
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toMatchObject({ transitioned: true });
  });

  it('revokes an expired worker claim when rejecting, so the worker cannot overwrite staff review', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parseStatus: 'processing', parseStartedAt: new Date(0) })]))
      .mockReturnValueOnce(queryChain([]));
    const update = queryChain([]);
    dbMock.update.mockReturnValue(update);
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await reviewParserReport({ reportId: 'r1', decision: 'reject', actorUserId: 'u1', now });
    expect(update.set).toHaveBeenCalledWith(expect.objectContaining({ parserReviewStatus: 'rejected', parseStartedAt: null }));
  });

  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  });

  it('approves and writes an audit row with the actor and status change', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report()]));
    const update = queryChain([{ id: 'r1' }]);
    const insert = queryChain(undefined);
    dbMock.update.mockReturnValue(update);
    dbMock.insert.mockReturnValue(insert);
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toEqual({ result: 'updated', parserReviewStatus: 'approved', transitioned: true, changed: true });
    expect(update.set).toHaveBeenCalledWith({ parserReviewStatus: 'approved', parseError: 'Approval ingestion pending' });
    // The same transaction claims the report for ingestion, so a concurrent re-parse is shut out.
    expect(update.set).toHaveBeenCalledWith({ parseStatus: 'processing', parseStartedAt: now });
    expect(insert.values).toHaveBeenCalledTimes(1);
    const audit = insert.values.mock.calls[0][0];
    expect(audit).toMatchObject({ clientId: 'c1', action: 'parser_review_approved', performedById: 'u1' });
    expect(JSON.parse(audit.details)).toEqual({ credit_report_id: 'r1', from: 'needs_review', to: 'approved' });
  });

  it.each([
    ['a baseline, proof or reinsertion charge', [{ id: 'charge-1' }]],
    ['a results verification', []],
  ] as const)('refuses approval with REPORT_IS_BILLING_EVIDENCE when %s cites the report, before claiming it', async (_label, charges) => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parsedAt: new Date('2024-01-01') })]))
      .mockReturnValueOnce(queryChain(charges))
      .mockReturnValueOnce(queryChain(charges.length ? [] : [{ id: 'engagement-1' }]));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toMatchObject({
      result: 'rejected', status: 409, code: 'REPORT_IS_BILLING_EVIDENCE', error: expect.stringMatching(/cited as evidence/i),
    });
    const { BILLING_EVIDENCE_MESSAGE } = await import('@/lib/report-reparse');
    expect(BILLING_EVIDENCE_MESSAGE).not.toMatch(/void|review/i);
    // Nothing is claimed, reviewed or audited, so the prior approved snapshot and review state are untouched.
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('approves a held re-parse that nothing cites (a detection run skipped it while it was held)', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parsedAt: new Date('2024-01-01'), rawData: '{"ingestionPending":true}' })]))
      .mockReturnValueOnce(queryChain([])).mockReturnValueOnce(queryChain([]));
    dbMock.update.mockReturnValue(queryChain([{ id: 'r1' }]));
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'updated', transitioned: true });
  });

  it('does not run the billing-evidence check for a report that was never parsed', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parsedAt: null })]));
    dbMock.update.mockReturnValue(queryChain([{ id: 'r1' }]));
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toMatchObject({ transitioned: true });
    expect(dbMock.select).toHaveBeenCalledTimes(1);
  });

  it('refuses to approve a parse that did not complete', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parseStatus: 'failed' })]));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'rejected', status: 409 });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('answers REPORT_PROCESSING, not PARSE_NOT_COMPLETED, for a report a live run holds while its status is still processing', async () => {
    const started = new Date(now.getTime() - 60_000);
    dbMock.select.mockReturnValueOnce(queryChain([report({ parseStatus: 'processing', parseStartedAt: started })]));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'REPORT_PROCESSING' });
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it('keeps PARSE_NOT_COMPLETED for an incomplete parse with no live claim', async () => {
    const stale = new Date(now.getTime() - 2 * 60 * 60 * 1000);
    dbMock.select.mockReturnValueOnce(queryChain([report({ parseStatus: 'processing', parseStartedAt: stale })]));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'PARSE_NOT_COMPLETED' });
  });

  it('returns 404 for an unknown report', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'reject', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'rejected', status: 404 });
  });

  it('moves detected charges citing the rejected report to needs_review with audit rows', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'approved' })]))
      .mockReturnValueOnce(queryChain([{ id: 'dc1', status: 'detected', matchSignals: JSON.stringify({ kind: 'gone' }) }, { id: 'dc2', status: 'needs_review', matchSignals: JSON.stringify({ kind: 'uncertain', reason: 'possible_transfer' }) }]));
    const update = queryChain([{ id: 'dc1' }]);
    const insert = queryChain(undefined);
    dbMock.update.mockReturnValue(update);
    dbMock.insert.mockReturnValue(insert);
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'reject', actorUserId: 'u1', now })).resolves.toEqual({ result: 'updated', parserReviewStatus: 'rejected', transitioned: false, changed: true });
    const { readableMatchSignals } = await import('@/lib/db-encryption');
    const sets = update.set.mock.calls.map((call) => call[0]);
    const chargeSet = sets.find((value) => value.status === 'needs_review');
    expect(chargeSet).toBeDefined();
    expect(chargeSet.matchSignals).not.toContain('proof_report_rejected');
    expect(JSON.parse(readableMatchSignals(chargeSet.matchSignals)!)).toMatchObject({ kind: 'gone', reviewReason: 'proof_report_rejected' });
    expect(JSON.parse(readableMatchSignals(chargeSet.matchSignals)!)).toMatchObject({ proofReportRejected: true });
    expect(sets.filter((value) => value.status === 'needs_review')).toHaveLength(1);
    // The already-flagged-for-review charge keeps its own reason and gains the rejected-proof flag.
    const flagged = sets.find((value) => value.status === undefined && value.matchSignals);
    expect(flagged.matchSignals).not.toContain('possible_transfer');
    expect(JSON.parse(readableMatchSignals(flagged.matchSignals)!)).toMatchObject({ kind: 'uncertain', reason: 'possible_transfer', proofReportRejected: true });
    expect(sets).toContainEqual({ parserReviewStatus: 'rejected' });
    const actions = insert.values.mock.calls.map((call) => call[0].action);
    expect(actions).toEqual(expect.arrayContaining(['deletion_charge_needs_review', 'deletion_charge_proof_report_rejected', 'parser_review_rejected']));
  });

  it('keeps typeChoices when rejecting a proof report rewrites matchSignals', async () => {
    const typeChoices = [
      { itemType: 'collection', amountCents: 15000 },
      { itemType: 'charge_off', amountCents: 20000 },
    ];
    dbMock.select
      .mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'approved' })]))
      .mockReturnValueOnce(queryChain([
        { id: 'dc1', status: 'needs_review', matchSignals: JSON.stringify({ kind: 'gone', reviewReason: 'item_types_disagree', typeChoices }) },
      ]));
    const update = queryChain([{ id: 'dc1' }]);
    dbMock.update.mockReturnValue(update);
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'reject', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'updated', parserReviewStatus: 'rejected' });
    const { readableMatchSignals } = await import('@/lib/db-encryption');
    const chargeSet = update.set.mock.calls.map((call) => call[0]).find((value) => value.matchSignals);
    expect(JSON.parse(readableMatchSignals(chargeSet.matchSignals)!)).toMatchObject({
      kind: 'gone',
      reviewReason: 'item_types_disagree',
      proofReportRejected: true,
      typeChoices,
    });
  });

  it.each(['{"kind":"gone","typeCh', '[]', '42', ''])('leaves damaged evidence as it is, so the charge still cannot be verified (%s)', async (damaged) => {
    dbMock.select
      .mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'approved' })]))
      .mockReturnValueOnce(queryChain([{ id: 'dc1', status: 'detected', matchSignals: damaged }]));
    const update = queryChain([{ id: 'dc1' }]);
    dbMock.update.mockReturnValue(update);
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'reject', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'updated', parserReviewStatus: 'rejected' });
    expect(update.set.mock.calls[0][0]).toMatchObject({ status: 'needs_review', matchSignals: damaged });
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

  it('locks the report row and the cited charges before deciding', async () => {
    const reportChain = queryChain([report({ parserReviewStatus: 'approved' })]);
    const chargeChain = queryChain([]);
    dbMock.select.mockReturnValueOnce(reportChain).mockReturnValueOnce(chargeChain);
    dbMock.update.mockReturnValue(queryChain([]));
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await reviewParserReport({ reportId: 'r1', decision: 'reject', actorUserId: 'u1', now });
    expect(reportChain.for).toHaveBeenCalledWith('update');
    expect(chargeChain.for).toHaveBeenCalledWith('update');
    expect(chargeChain.orderBy).toHaveBeenCalled();
  });

  it('locks the report row when approving', async () => {
    const reportChain = queryChain([report()]);
    dbMock.select.mockReturnValueOnce(reportChain);
    dbMock.update.mockReturnValue(queryChain([]));
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now });
    expect(reportChain.for).toHaveBeenCalledWith('update');
  });

  it('treats a charge that became verified between read and update as confirmed', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'approved' })]))
      .mockReturnValueOnce(queryChain([{ id: 'dc1', status: 'detected', matchSignals: null }]));
    dbMock.update.mockReturnValue(queryChain([]));
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'reject', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'CHARGES_CONFIRMED' });
    // The report status is never changed after the failed charge update (the transaction rolls back).
    expect(dbMock.update.mock.calls.length).toBe(1);
  });

  it('a second approval is a no-op: no claim, no audit row, transitioned false', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'approved' })]));
    dbMock.update.mockReturnValue(queryChain([]));
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toEqual({ result: 'updated', parserReviewStatus: 'approved', transitioned: false, changed: false });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('claims an already ingested report for billing without changing its completed status', async () => {
    // An analysis row cites the report, so the full pipeline already ran for it.
    dbMock.select.mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'rejected' })])).mockReturnValueOnce(queryChain([{ id: 'a1' }]));
    const update = queryChain([{ id: 'r1' }]);
    dbMock.update.mockReturnValue(update);
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toEqual({ result: 'updated', parserReviewStatus: 'approved', transitioned: false, changed: true });
    expect(update.set).toHaveBeenCalledTimes(1);
    expect(update.set).toHaveBeenCalledWith({ parserReviewStatus: 'approved', parseStartedAt: now, parseError: 'Billing checks pending' });
  });

  it('needs_review -> rejected -> approved still ingests: no analysis row means the pipeline never ran', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'rejected' })])).mockReturnValueOnce(queryChain([]));
    const update = queryChain([{ id: 'r1' }]);
    dbMock.update.mockReturnValue(update);
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toEqual({ result: 'updated', parserReviewStatus: 'approved', transitioned: true, changed: true });
    expect(update.set).toHaveBeenCalledWith({ parseStatus: 'processing', parseStartedAt: now });
  });

  it('refuses approval with 409 REPORT_PROCESSING while a fresh parse lock is held, even when the status says completed', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parseStartedAt: new Date(now.getTime() - 60_000) })]));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'REPORT_PROCESSING' });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('approves when the parse lock is older than 30 minutes (presumed dead)', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parseStartedAt: new Date(now.getTime() - 31 * 60 * 1000) })]));
    dbMock.update.mockReturnValue(queryChain([{ id: 'r1' }]));
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'updated', transitioned: true });
  });

  it('maps a live-file-hash unique violation on approval to 409 DUPLICATE_REPORT', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'rejected' })])).mockReturnValueOnce(queryChain([]));
    dbMock.update.mockImplementation(() => { throw Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'credit_reports_client_file_hash_live_key' }); });
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'DUPLICATE_REPORT' });
  });

  it('rethrows any other unique violation', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'rejected' })])).mockReturnValueOnce(queryChain([]));
    dbMock.update.mockImplementation(() => { throw Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'other_key' }); });
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).rejects.toThrow('duplicate key');
  });

  it('refuses with 409 when another parse holds the report, so nothing is half-approved', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report()]));
    // Status update succeeds, the claim returns no row: a fresh parse already holds the report.
    dbMock.update.mockReturnValueOnce(queryChain([{ id: 'r1' }])).mockReturnValueOnce(queryChain([]));
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'REPORT_PROCESSING' });
    // The audit row is never written (the transaction would roll back the status flip).
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('refuses a rejection with 409 REPORT_PROCESSING while a fresh parse lock is held (the pipeline would overwrite it with approved)', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'approved', parseStartedAt: new Date(now.getTime() - 60_000) })]));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'reject', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'REPORT_PROCESSING' });
    expect(dbMock.select).toHaveBeenCalledTimes(1); // the cited charges were never even read
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('rejects when the parse lock is older than 30 minutes (presumed dead)', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'approved', parseStartedAt: new Date(now.getTime() - 31 * 60 * 1000) })])).mockReturnValueOnce(queryChain([]));
    dbMock.update.mockReturnValue(queryChain([{ id: 'r1' }]));
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'reject', actorUserId: 'u1', now })).resolves.toMatchObject({ result: 'updated', parserReviewStatus: 'rejected' });
  });

  it('legacy held reports with no analysis still ingest after rejection and later approval', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'needs_review' })])).mockReturnValueOnce(queryChain([]));
    const update = queryChain([{ id: 'r1' }]);
    dbMock.update.mockReturnValue(update);
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    await expect(reviewParserReport({ reportId: 'r1', decision: 'reject', actorUserId: 'u1', now })).resolves.toMatchObject({ parserReviewStatus: 'rejected', transitioned: false });
    dbMock.select.mockReset();
    dbMock.select.mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'rejected' })])).mockReturnValueOnce(queryChain([])); // no analysis row
    await expect(reviewParserReport({ reportId: 'r1', decision: 'approve', actorUserId: 'u1', now })).resolves.toEqual({ result: 'updated', parserReviewStatus: 'approved', transitioned: true, changed: true });
    expect(update.set).toHaveBeenCalledWith({ parseStatus: 'processing', parseStartedAt: now });
  });

  it('says invoiced charges must be voided or reversed', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([report({ parserReviewStatus: 'approved' })]))
      .mockReturnValueOnce(queryChain([{ id: 'dc1', status: 'invoiced', matchSignals: null }]));
    const { reviewParserReport } = await import('@/lib/parser-review-store');
    const outcome = await reviewParserReport({ reportId: 'r1', decision: 'reject', actorUserId: 'u1', now });
    expect(outcome).toMatchObject({ result: 'rejected', code: 'CHARGES_CONFIRMED' });
    expect((outcome as { error: string }).error).toMatch(/voided or reversed/);
  });
});
