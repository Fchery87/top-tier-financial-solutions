import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decrypt, isCiphertextValue } from '@/lib/encryption';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import type { MatchRow } from '@/lib/deletion-matching';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), transaction: vi.fn() }));
const loadersMock = vi.hoisted(() => ({ loadReportMatchRows: vi.fn(), loadBaselineRow: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/deletion-detection', () => loadersMock);
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));

import { planReinsertionFlags, resolveReinsertion, runReinsertionCheck } from '@/lib/reinsertion-check';
import { logServerEvent } from '@/lib/server-logger';

const NOW = new Date('2026-05-01T12:00:00.000Z');
const ISSUED = new Date('2026-02-01T00:00:00.000Z');

const baseline: MatchRow = {
  id: 'base-1',
  bureau: 'experian',
  creditorName: 'Midland Credit',
  originalCreditor: 'Chase',
  accountNumber: 'XXXX1234',
  accountType: 'collection',
  accountStatus: 'collection',
  dateOpened: new Date('2020-05-01T00:00:00.000Z'),
  balance: 500,
  isNegative: true,
};
const presentRow: MatchRow = { ...baseline, id: 'new-1' };
const otherBureauRow: MatchRow = { ...baseline, id: 'tu-1', bureau: 'transunion' };
const unrelatedRow: MatchRow = { ...baseline, id: 'new-2', creditorName: 'Capital One', originalCreditor: null, accountNumber: 'XXXX9876', accountType: 'revolving', accountStatus: 'open', dateOpened: new Date('2015-01-01T00:00:00.000Z'), balance: 100, isNegative: false };

const charge = { id: 'dc-1', bureau: 'experian' as const, baseline, issuedAt: ISSUED };
const report = (o: Partial<{ bureau: string | null; reportDate: Date; approved: boolean }> = {}) => ({
  id: 'r-2', bureau: 'combined', reportDate: new Date('2026-04-15T00:00:00.000Z'), approved: true, ...o,
});

describe('planReinsertionFlags', () => {
  it('flags a charge whose item is present on an approved, covering report inside the window', () => {
    expect(planReinsertionFlags({ charges: [charge], report: report(), rows: [presentRow] })).toEqual(['dc-1']);
  });

  it('does not flag outside the window', () => {
    expect(planReinsertionFlags({ charges: [charge], report: report({ reportDate: new Date('2026-08-02T00:00:00.000Z') }), rows: [presentRow] })).toEqual([]);
    expect(planReinsertionFlags({ charges: [charge], report: report({ reportDate: new Date('2026-01-15T00:00:00.000Z') }), rows: [presentRow] })).toEqual([]);
  });

  it('does not flag when the report does not cover the bureau', () => {
    expect(planReinsertionFlags({ charges: [charge], report: report({ bureau: 'transunion' }), rows: [presentRow] })).toEqual([]);
    expect(planReinsertionFlags({ charges: [charge], report: report(), rows: [otherBureauRow] })).toEqual([]);
  });

  it('does not flag when the report is not approved', () => {
    expect(planReinsertionFlags({ charges: [charge], report: report({ approved: false }), rows: [presentRow] })).toEqual([]);
  });

  it('does not flag when the match is only uncertain', () => {
    // Same creditor, no digits, different month opened: a weak candidate, not the same account.
    const weak: MatchRow = { ...baseline, id: 'weak-1', accountNumber: null, dateOpened: new Date('2018-01-01T00:00:00.000Z'), balance: 9000 };
    expect(planReinsertionFlags({ charges: [charge], report: report(), rows: [weak, unrelatedRow] })).toEqual([]);
  });

  it('does not flag when the item is gone', () => {
    expect(planReinsertionFlags({ charges: [charge], report: report(), rows: [unrelatedRow] })).toEqual([]);
  });

  it('flags a likely transfer (same balance under a new collector) for staff review', () => {
    const sold: MatchRow = { ...baseline, id: 'sold-1', creditorName: 'Portfolio Recovery', originalCreditor: null, accountNumber: 'XXXX5555', balance: 510 };
    expect(planReinsertionFlags({ charges: [charge], report: report(), rows: [sold] })).toEqual(['dc-1']);
  });

  it('flags when any transfer-like row agrees, even after an unrelated one (probe)', () => {
    const unrelated: MatchRow = { ...baseline, id: 'pra-1', creditorName: 'Portfolio Recovery', originalCreditor: 'Verizon', accountNumber: 'XXXX5555', balance: 90 };
    const lvnv: MatchRow = { ...baseline, id: 'lvnv-1', creditorName: 'LVNV Funding', originalCreditor: 'Chase', accountNumber: 'XXXX7777', balance: 505 };
    expect(planReinsertionFlags({ charges: [charge], report: report(), rows: [unrelated, lvnv] })).toEqual(['dc-1']);
  });

  it('ignores transfer-like rows with no known bureau', () => {
    const sold: MatchRow = { ...baseline, id: 'sold-1', bureau: null, creditorName: 'Portfolio Recovery', originalCreditor: null, accountNumber: 'XXXX5555', balance: 510 };
    // An unrelated experian row keeps the report covering experian; the bureau-less look-alike must not count.
    const experianOther: MatchRow = { ...unrelatedRow, id: 'exp-2', bureau: 'experian' };
    expect(planReinsertionFlags({ charges: [charge], report: report(), rows: [experianOther, sold] })).toEqual([]);
  });

  it('reads bureaus the same way the coverage rule does', () => {
    const tuCharge = { ...charge, bureau: 'transunion' as const, baseline: { ...baseline, bureau: 'transunion' } };
    const spaced: MatchRow = { ...presentRow, bureau: ' TransUnion ' };
    expect(planReinsertionFlags({ charges: [tuCharge], report: report(), rows: [spaced] })).toEqual(['dc-1']);
    const unknown: MatchRow = { ...presentRow, bureau: 'Trans Union' };
    expect(planReinsertionFlags({ charges: [tuCharge], report: report(), rows: [unknown, { ...unrelatedRow, bureau: 'transunion' }] })).toEqual([]);
  });

  it('does not flag an unrelated collection under another collector', () => {
    const otherDebt: MatchRow = { ...baseline, id: 'other-1', creditorName: 'Portfolio Recovery', originalCreditor: 'Verizon', accountNumber: 'XXXX5555', balance: 90 };
    expect(planReinsertionFlags({ charges: [charge], report: report(), rows: [otherDebt] })).toEqual([]);
  });
});

/** A tx stand-in: selects answer in order; updates answer from `updateRows` in order (default one row). */
function recordingTx(selects: unknown[][], updateRows: unknown[][] = []) {
  const sets: Array<Record<string, unknown>> = [];
  const inserts: Array<{ table: unknown; values: Record<string, unknown> }> = [];
  const select = vi.fn();
  for (const rows of selects) select.mockReturnValueOnce(queryChain(rows));
  select.mockImplementation(() => queryChain([]));
  let updateIndex = 0;
  const tx = {
    select,
    update: vi.fn(() => {
      const chain = queryChain(updateRows[updateIndex] ?? [{ id: 'updated' }]);
      updateIndex += 1;
      chain.set.mockImplementation((values: Record<string, unknown>) => {
        sets.push(values);
        return chain;
      });
      return chain;
    }),
    insert: vi.fn((table: unknown) => {
      const chain = queryChain(undefined);
      chain.values.mockImplementation((values: Record<string, unknown>) => {
        inserts.push({ table, values });
        return chain;
      });
      return chain;
    }),
  };
  dbMock.transaction.mockImplementationOnce(async (callback: (executor: typeof tx) => Promise<unknown>) => callback(tx));
  return { tx, sets, inserts };
}

const approvedReport = { id: 'r-2', clientId: 'client-1', bureau: 'combined', parseStatus: 'completed', parserReviewStatus: 'approved', reportDate: new Date('2026-04-15T00:00:00.000Z') };
const invoicedCharge = { id: 'dc-1', bureau: 'experian', baselineReportId: 'r-1', negativeItemId: 'ni-1', invoiceId: 'inv-1', issuedAt: ISSUED };

describe('runReinsertionCheck', () => {
  it('discards findings when a successor has already finished and released the report', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([approvedReport]))
      .mockReturnValueOnce(queryChain([invoicedCharge])).mockReturnValueOnce(queryChain([]));
    const { sets, inserts } = recordingTx([[{ ...approvedReport, parseStartedAt: null }], [{ id: 'dc-1' }]]);
    expect(await runReinsertionCheck({ reportId: 'r-2', now: NOW, claimedAt: NOW })).toEqual({ flagged: 0 });
    expect(sets).toEqual([]);
    expect(inserts).toEqual([]);
  });

  beforeEach(() => {
    vi.resetAllMocks();
    loadersMock.loadReportMatchRows.mockResolvedValue([presentRow]);
    loadersMock.loadBaselineRow.mockResolvedValue(baseline);
  });

  it('flags an invoiced charge that reappeared and audits it in the same transaction', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([approvedReport]))
      .mockReturnValueOnce(queryChain([invoicedCharge]))
      .mockReturnValueOnce(queryChain([]));
    const { tx, sets, inserts } = recordingTx([
      [{ parseStatus: 'completed', parserReviewStatus: 'approved' }],
      [{ id: 'dc-1' }],
    ]);
    await expect(runReinsertionCheck({ reportId: 'r-2', now: NOW })).resolves.toEqual({ flagged: 1 });
    expect(tx.select).toHaveBeenCalledTimes(2);
    expect(sets).toEqual([{ reinsertionFlaggedAt: NOW, reinsertionReportId: 'r-2', updatedAt: NOW }]);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].values).toMatchObject({ action: 'deletion_charge_reinsertion_flagged', clientId: 'client-1', invoiceId: 'inv-1', performedById: null, ipAddress: null });
    expect(JSON.parse(inserts[0].values.details as string)).toMatchObject({ deletion_charge_id: 'dc-1', reinsertion_report_id: 'r-2', classification: 'present' });
    expect(loadersMock.loadBaselineRow).toHaveBeenCalledWith({ baselineReportId: 'r-1', negativeItemId: 'ni-1', bureau: 'experian' });
  });

  it('checks a manual-item charge against its own baseline instead of skipping it', async () => {
    // The baseline loadBaselineRow builds for a manual item: the item's own values, no account digits or date opened.
    const manualBaseline: MatchRow = { id: 'ni-1', bureau: 'experian', creditorName: 'Midland Credit', originalCreditor: null, accountNumber: null, accountType: null, accountStatus: null, dateOpened: null, balance: 500, isNegative: true };
    loadersMock.loadBaselineRow.mockResolvedValue(manualBaseline);
    dbMock.select
      .mockReturnValueOnce(queryChain([approvedReport]))
      .mockReturnValueOnce(queryChain([invoicedCharge]))
      .mockReturnValueOnce(queryChain([]));
    // Without a date opened or digits the matcher cannot call it present, so nothing is flagged automatically.
    await expect(runReinsertionCheck({ reportId: 'r-2', now: NOW })).resolves.toEqual({ flagged: 0 });
    expect(loadersMock.loadReportMatchRows).toHaveBeenCalledWith('r-2');
    expect(vi.mocked(logServerEvent)).not.toHaveBeenCalledWith(expect.objectContaining({ event: 'reinsertion_check.baseline_row_not_found' }));
  });

  it('does not re-flag or re-audit a charge flagged meanwhile', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([approvedReport]))
      .mockReturnValueOnce(queryChain([invoicedCharge]))
      .mockReturnValueOnce(queryChain([]));
    const { inserts } = recordingTx([
      [{ parseStatus: 'completed', parserReviewStatus: 'approved' }],
      [{ id: 'dc-1' }],
    ], [[]]);
    await expect(runReinsertionCheck({ reportId: 'r-2', now: NOW })).resolves.toEqual({ flagged: 0 });
    expect(inserts).toEqual([]);
  });

  it('does not re-flag a charge staff already dismissed for this report', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([approvedReport]))
      .mockReturnValueOnce(queryChain([invoicedCharge]))
      .mockReturnValueOnce(queryChain([{ details: JSON.stringify({ deletion_charge_id: 'dc-1', reinsertion_report_id: 'r-2' }) }]));
    await expect(runReinsertionCheck({ reportId: 'r-2', now: NOW })).resolves.toEqual({ flagged: 0 });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('does nothing for a report that is not approved', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ ...approvedReport, parserReviewStatus: 'needs_review' }]));
    await expect(runReinsertionCheck({ reportId: 'r-2', now: NOW })).resolves.toEqual({ flagged: 0 });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('writes nothing when approval was withdrawn before the write', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([approvedReport]))
      .mockReturnValueOnce(queryChain([invoicedCharge]))
      .mockReturnValueOnce(queryChain([]));
    const { sets, inserts } = recordingTx([[{ parseStatus: 'completed', parserReviewStatus: 'rejected' }]]);
    await expect(runReinsertionCheck({ reportId: 'r-2', now: NOW })).resolves.toEqual({ flagged: 0 });
    expect(sets).toEqual([]);
    expect(inserts).toEqual([]);
  });

  it('skips a charge whose baseline row cannot be found', async () => {
    loadersMock.loadBaselineRow.mockResolvedValue(null);
    dbMock.select
      .mockReturnValueOnce(queryChain([approvedReport]))
      .mockReturnValueOnce(queryChain([invoicedCharge]))
      .mockReturnValueOnce(queryChain([]));
    await expect(runReinsertionCheck({ reportId: 'r-2', now: NOW })).resolves.toEqual({ flagged: 0 });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });
});

const actor = { actorUserId: 'staff-1', ipAddress: '1.2.3.4', now: NOW };
const lockedCharge = (o: Record<string, unknown> = {}) => ({
  id: 'dc-1',
  clientId: 'client-1',
  status: 'invoiced',
  invoiceLineItemId: 'line-1',
  creditLineItemId: null,
  refundPaymentId: null,
  reinsertionFlaggedAt: new Date('2026-04-20T00:00:00.000Z'),
  reinsertionReportId: 'r-2',
  creditorName: 'Midland Credit',
  bureau: 'experian',
  amountCents: 15000,
  ...o,
});
const peek = (o: Record<string, unknown> = {}) => ({ clientId: 'client-1', invoiceLineItemId: 'line-1', reinsertionReportId: 'r-2', ...o });

describe('resolveReinsertion', () => {
  beforeEach(() => vi.resetAllMocks());

  it('refuses a charge of another client', async () => {
    recordingTx([[peek({ clientId: 'client-2' })]]);
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'dismiss', ...actor }))
      .resolves.toMatchObject({ result: 'rejected', status: 404 });
  });

  it('dismiss clears the flag with an audit reason, leaving the charge billable', async () => {
    const { sets, inserts } = recordingTx([
      [peek()],
      [{ id: 'r-2' }],
      [{ invoiceId: 'inv-1' }],
      [{ id: 'inv-1', status: 'pending', amount: 15000 }],
      [lockedCharge()],
    ]);
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'dismiss', reason: 'Different account', ...actor }))
      .resolves.toEqual({ result: 'updated', status: 'invoiced' });
    expect(sets).toEqual([{ reinsertionFlaggedAt: null, reinsertionReportId: null, updatedAt: NOW }]);
    expect(inserts[0].values).toMatchObject({ action: 'deletion_charge_reinsertion_dismissed', performedById: 'staff-1', ipAddress: '1.2.3.4' });
    expect(JSON.parse(inserts[0].values.details as string)).toMatchObject({ deletion_charge_id: 'dc-1', reinsertion_report_id: 'r-2', reason: 'Different account' });
  });

  it('dismiss and confirm refuse a charge with no open flag', async () => {
    recordingTx([[peek()], [{ id: 'r-2' }], [{ invoiceId: 'inv-1' }], [{ id: 'inv-1', status: 'pending', amount: 15000 }], [lockedCharge({ reinsertionFlaggedAt: null })]]);
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'dismiss', reason: 'x', ...actor }))
      .resolves.toMatchObject({ result: 'rejected', status: 409, code: 'NOT_FLAGGED' });
    // A reversed charge keeps its flag as history but cannot be confirmed (reversed) twice.
    recordingTx([[peek()], [{ id: 'r-2' }], [{ invoiceId: 'inv-1' }], [{ id: 'inv-1', status: 'paid', amount: 15000 }], [lockedCharge({ status: 'reversed' })]]);
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'confirm', ...actor }))
      .resolves.toMatchObject({ result: 'rejected', status: 409, code: 'NOT_FLAGGED' });
  });

  it('confirm on an unpaid invoice asks staff to void it first', async () => {
    const { sets, inserts } = recordingTx([
      [peek()],
      [{ id: 'r-2' }],
      [{ invoiceId: 'inv-1' }],
      [{ id: 'inv-1', status: 'pending', amount: 15000 }],
      [lockedCharge()],
      [],
    ]);
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'confirm', ...actor }))
      .resolves.toMatchObject({ result: 'rejected', status: 409, code: 'INVOICE_UNPAID_VOID_FIRST', invoiceId: 'inv-1' });
    expect(sets).toEqual([]);
    expect(inserts).toEqual([]);
  });

  it('confirm treats a paid-then-fully-refunded invoice as unpaid', async () => {
    recordingTx([
      [peek()], [{ id: 'r-2' }], [{ invoiceId: 'inv-1' }], [{ id: 'inv-1', status: 'refunded', amount: 15000 }], [lockedCharge()],
      [{ kind: 'payment', amountCents: 15000, receivedAt: NOW }, { kind: 'refund', amountCents: 15000, receivedAt: NOW }],
    ]);
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'confirm', ...actor }))
      .resolves.toMatchObject({ code: 'INVOICE_UNPAID_VOID_FIRST', invoiceId: 'inv-1' });
  });

  it('confirm after the void rejects the verified charge as reinserted, keeps optional staff explanation in audit note, and creates a staff task', async () => {
    const { sets, inserts } = recordingTx([
      [peek({ invoiceLineItemId: null })],
      [{ id: 'r-2' }],
      [lockedCharge({ status: 'verified', invoiceLineItemId: null })],
    ]);
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'confirm', reason: 'Confirmed on April report', ...actor }))
      .resolves.toEqual({ result: 'updated', status: 'rejected' });
    expect(sets).toEqual([{ status: 'rejected', rejectedById: 'staff-1', rejectionReason: expect.any(String), updatedAt: NOW }]);
    expect(isCiphertextValue(sets[0].rejectionReason)).toBe(true);
    expect(decrypt(String(sets[0].rejectionReason))).toBe('reinserted');
    const audit = inserts.find((row) => row.values.action === 'deletion_charge_rejected');
    expect(audit?.values).toMatchObject({ performedById: 'staff-1', ipAddress: '1.2.3.4' });
    expect(JSON.parse(audit?.values.details as string)).toMatchObject({
      from: 'verified',
      to: 'rejected',
      reason: 'reinserted',
      note: 'Confirmed on April report',
    });
    const task = inserts.find((row) => row.values.title);
    expect(task?.values).toMatchObject({
      title: 'Re-dispute reinserted item (Experian)', clientId: 'client-1', createdById: 'staff-1', visibleToClient: false,
    });
  });

  it('gives two confirmed reinsertions for the same client and bureau distinguishable, PII-free tasks', async () => {
    const taskFor = async (chargeId: string) => {
      const { inserts } = recordingTx([[peek({ invoiceLineItemId: null })], [{ id: 'r-2' }], [lockedCharge({ status: 'verified', invoiceLineItemId: null })]]);
      await resolveReinsertion({ chargeId, clientId: 'client-1', action: 'confirm', ...actor });
      return inserts.find((row) => row.values.title)?.values as { description: string };
    };
    const first = await taskFor('dc-1');
    const second = await taskFor('dc-2');
    expect(first.description).toContain('dc-1');
    expect(second.description).toContain('dc-2');
    expect(first.description).not.toBe(second.description);
    expect(JSON.stringify([first, second])).not.toMatch(/MIDLAND/i);
  });

  it('confirm on a paid invoice reverses the charge, leaving an open credit, and creates a staff task', async () => {
    const { sets, inserts } = recordingTx([
      [peek()], [{ id: 'r-2' }], [{ invoiceId: 'inv-1' }], [{ id: 'inv-1', status: 'paid', amount: 15000 }], [lockedCharge()],
      [{ kind: 'payment', amountCents: 15000, receivedAt: NOW }],
    ]);
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'confirm', reason: 'Back on Experian', ...actor }))
      .resolves.toEqual({ result: 'updated', status: 'reversed' });
    expect(sets).toEqual([{ status: 'reversed', reversedAt: NOW, reversedById: 'staff-1', reversalReason: expect.any(String), updatedAt: NOW }]);
    expect(isCiphertextValue(sets[0].reversalReason)).toBe(true);
    expect(String(sets[0].reversalReason)).not.toContain('Back on Experian');
    expect(decrypt(String(sets[0].reversalReason))).toBe('Back on Experian');
    expect(inserts.map((row) => row.values.action ?? 'task')).toEqual(['deletion_charge_reversed', 'task']);
    expect(inserts[0].values).toMatchObject({ invoiceId: 'inv-1', performedById: 'staff-1', ipAddress: '1.2.3.4' });
    expect(JSON.parse(inserts[0].values.details as string)).not.toHaveProperty('reason');
    expect(JSON.parse(inserts[0].values.details as string)).not.toHaveProperty('note');
  });

  it('confirm on a partly paid invoice with less paid than the charge asks to void first ($300, paid $50)', async () => {
    const { sets } = recordingTx([
      [peek()], [{ id: 'r-2' }], [{ invoiceId: 'inv-1' }], [{ id: 'inv-1', status: 'pending', amount: 30000 }], [lockedCharge({ amountCents: 20000 })],
      [{ kind: 'payment', amountCents: 5000, receivedAt: NOW }],
    ]);
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'confirm', ...actor }))
      .resolves.toMatchObject({ result: 'rejected', status: 409, code: 'INVOICE_UNPAID_VOID_FIRST', invoiceId: 'inv-1' });
    expect(sets).toEqual([]);
  });

  it('confirm on a partly paid invoice that covers the charge reverses it for the full amount ($300, paid $200)', async () => {
    const { sets, inserts } = recordingTx([
      [peek()], [{ id: 'r-2' }], [{ invoiceId: 'inv-1' }], [{ id: 'inv-1', status: 'pending', amount: 30000 }], [lockedCharge({ amountCents: 20000 })],
      [{ kind: 'payment', amountCents: 20000, receivedAt: NOW }],
    ]);
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'confirm', ...actor }))
      .resolves.toEqual({ result: 'updated', status: 'reversed' });
    expect(sets[0]).toMatchObject({ status: 'reversed', reversalReason: expect.any(String) });
    expect(isCiphertextValue(sets[0].reversalReason)).toBe(true);
    expect(decrypt(String(sets[0].reversalReason))).toBe('reinserted');
    expect(JSON.parse(inserts[0].values.details as string)).toMatchObject({ credit_cents: 20000, net_paid_cents: 20000 });
  });

  const reversedAt = new Date('2026-04-25T15:00:00.000Z');
  const settleSelects = (o: { refund?: Record<string, unknown>; invoiceStatus?: string; charge?: Record<string, unknown>; settled?: unknown[] } = {}) => [
    [peek()],
    [{ id: 'r-2' }],
    [{ id: 'pay-9', invoiceId: 'inv-1' }],
    [{ id: 'inv-1', status: o.invoiceStatus ?? 'paid', amount: 15000 }],
    [{ id: 'pay-9', amountCents: 15000, receivedAt: new Date('2026-04-25T00:00:00.000Z'), ...o.refund }],
    [lockedCharge({ status: 'reversed', reversedAt, ...o.charge })],
    o.settled ?? [],
  ];

  it('confirm subtracts credits already owed on this invoice ($300 invoice, $100 paid)', async () => {
    const invoiceRows = [[peek()], [{ id: 'r-2' }], [{ invoiceId: 'inv-1' }], [{ id: 'inv-1', status: 'pending', amount: 30000 }]];
    const paid = [{ kind: 'payment', amountCents: 10000, receivedAt: NOW }];
    const first = recordingTx([...invoiceRows, [lockedCharge({ amountCents: 10000 })], paid, []]);
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'confirm', ...actor }))
      .resolves.toEqual({ result: 'updated', status: 'reversed' });
    expect(first.sets[0]).toMatchObject({ status: 'reversed' });

    // A second charge on the same invoice: the $100 paid is already owed back for the first one.
    const second = recordingTx([...invoiceRows, [lockedCharge({ id: 'dc-2', amountCents: 10000 })], paid, [{ amountCents: 10000 }]]);
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'confirm', ...actor }))
      .resolves.toMatchObject({ result: 'rejected', status: 409, code: 'INVOICE_UNPAID_VOID_FIRST', invoiceId: 'inv-1' });
    expect(second.sets).toEqual([]);
  });

  it('settle_by_refund records the refund on a reversed charge with an open credit', async () => {
    const { tx, sets, inserts } = recordingTx(settleSelects());
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'settle_by_refund', refundPaymentId: 'pay-9', ...actor }))
      .resolves.toEqual({ result: 'updated', status: 'reversed' });
    expect(sets).toEqual([{ refundPaymentId: 'pay-9', updatedAt: NOW }]);
    expect(inserts[0].values).toMatchObject({ action: 'reinsertion_credit_settled_by_refund', invoiceId: 'inv-1', performedById: 'staff-1' });
    // The refund row itself is locked (FOR UPDATE) before the charge.
    const refundLock = tx.select.mock.results[4].value as { for: ReturnType<typeof vi.fn> };
    expect(refundLock.for).toHaveBeenCalledWith('update');
  });

  it('settle_by_refund cashes out an open credit with a refund of the uncommitted amount', async () => {
    // Invoice A $200 paid; c1 $100 reversed with an open credit; staff refunded $100 (the uncommitted amount).
    const { sets } = recordingTx(settleSelects({ refund: { amountCents: 10000 }, charge: { amountCents: 10000 } }));
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'settle_by_refund', refundPaymentId: 'pay-9', ...actor }))
      .resolves.toEqual({ result: 'updated', status: 'reversed' });
    expect(sets).toEqual([{ refundPaymentId: 'pay-9', updatedAt: NOW }]);
  });

  it('settle_by_refund lets one refund settle two charges only while it covers both', async () => {
    const ok = recordingTx(settleSelects({ refund: { amountCents: 30000 }, settled: [{ amountCents: 15000 }] }));
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'settle_by_refund', refundPaymentId: 'pay-9', ...actor }))
      .resolves.toEqual({ result: 'updated', status: 'reversed' });
    expect(ok.sets).toEqual([{ refundPaymentId: 'pay-9', updatedAt: NOW }]);

    const short = recordingTx(settleSelects({ refund: { amountCents: 25000 }, settled: [{ amountCents: 15000 }] }));
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'settle_by_refund', refundPaymentId: 'pay-9', ...actor }))
      .resolves.toMatchObject({ result: 'rejected', status: 409, code: 'REFUND_INSUFFICIENT' });
    expect(short.sets).toEqual([]);
  });

  it('settle_by_refund refuses a refund smaller than the charge', async () => {
    recordingTx(settleSelects({ refund: { amountCents: 14999 } }));
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'settle_by_refund', refundPaymentId: 'pay-9', ...actor }))
      .resolves.toMatchObject({ code: 'REFUND_INSUFFICIENT' });
  });

  it('settle_by_refund refuses a refund made before the reversal, or on a voided invoice', async () => {
    recordingTx(settleSelects({ refund: { receivedAt: new Date('2026-04-24T23:00:00.000Z') } }));
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'settle_by_refund', refundPaymentId: 'pay-9', ...actor }))
      .resolves.toMatchObject({ result: 'rejected', status: 409, code: 'REFUND_NOT_ELIGIBLE' });
    recordingTx(settleSelects({ invoiceStatus: 'void' }));
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'settle_by_refund', refundPaymentId: 'pay-9', ...actor }))
      .resolves.toMatchObject({ code: 'REFUND_NOT_ELIGIBLE' });
  });

  it('settle_by_refund refuses an unknown refund or one of another client', async () => {
    recordingTx([[peek()], [{ id: 'r-2' }], []]);
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'settle_by_refund', refundPaymentId: 'pay-x', ...actor }))
      .resolves.toMatchObject({ result: 'rejected', status: 400, code: 'REFUND_NOT_FOUND' });
    recordingTx([[peek()], [{ id: 'r-2' }]]);
    await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'settle_by_refund', ...actor }))
      .resolves.toMatchObject({ code: 'REFUND_NOT_FOUND' });
  });

  it('settle_by_refund refuses a charge that is not reversed, or whose credit is already applied or refunded', async () => {
    for (const state of [{ status: 'invoiced' }, { creditLineItemId: 'credit-line' }, { refundPaymentId: 'pay-1' }]) {
      const { sets } = recordingTx(settleSelects({ charge: state }));
      await expect(resolveReinsertion({ chargeId: 'dc-1', clientId: 'client-1', action: 'settle_by_refund', refundPaymentId: 'pay-9', ...actor }))
        .resolves.toMatchObject({ result: 'rejected', status: 409, code: 'NOT_REVERSED' });
      expect(sets).toEqual([]);
    }
  });
});
