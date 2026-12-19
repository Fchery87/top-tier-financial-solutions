vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), transaction: vi.fn(), insert: vi.fn() }));
const factsMock = vi.hoisted(() => ({ loadPayableFacts: vi.fn(), lockEngagementBillingFacts: vi.fn() }));
const readinessMock = vi.hoisted(() => ({ decideInvoicePayable: vi.fn() }));
const emailMock = vi.hoisted(() => ({ triggerAutomation: vi.fn() }));
const logMock = vi.hoisted(() => vi.fn());
const configMock = vi.hoisted(() => ({ getPaymentsConfig: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/billing-facts', () => factsMock);
vi.mock('@/lib/billing-readiness', () => readinessMock);
vi.mock('@/lib/email-service', () => emailMock);
vi.mock('@/lib/payments/config', () => configMock);
vi.mock('@/lib/server-logger', () => ({ logServerEvent: logMock }));

import { createRoundDraft, issueRoundInvoice } from '@/lib/round-invoice-store';

const NOW = new Date('2027-02-01T00:00:00.000Z');

/** A tx stand-in: selects answer in order; updates return `updateRows`; set/values payloads are recorded. */
function recordingTx(selects: unknown[][], updateRows: unknown[] = [{ id: 'row' }]) {
  const sets: Array<Record<string, unknown>> = [];
  const inserts: unknown[] = [];
  const select = vi.fn();
  for (const rows of selects) select.mockReturnValueOnce(queryChain(rows));
  const tx = {
    select,
    update: vi.fn(() => {
      const chain = queryChain(updateRows);
      chain.set.mockImplementation((values: Record<string, unknown>) => {
        sets.push(values);
        return chain;
      });
      return chain;
    }),
    insert: vi.fn(() => {
      const chain = queryChain(undefined);
      chain.values.mockImplementation((values: unknown) => {
        inserts.push(values);
        return chain;
      });
      return chain;
    }),
  };
  dbMock.transaction.mockImplementation(async (work: (t: typeof tx) => unknown) => work(tx));
  return { tx, sets, inserts };
}

const draftInput = { clientId: 'client-1', engagementId: 'e1', round: 2, actorUserId: 'staff-1', ipAddress: '1.2.3.4', now: NOW };
const verifiedCharge = (id: string, amountCents: number, disputeRound = 2) => ({
  id, creditorName: 'Midland Credit', itemType: 'collection', bureau: 'experian', amountCents,
  disputeRound, status: 'verified', invoiceLineItemId: null, reinsertionFlaggedAt: null,
});

describe('createRoundDraft', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('refuses NOTHING_TO_BILL when the round has no verified charges, even with open credits', async () => {
    const { inserts } = recordingTx([[{ id: 'e1' }], [], [], [{ chargeId: 'r1', creditorName: 'LVNV', bureau: 'equifax', amountCents: 100 }]]);
    await expect(createRoundDraft(draftInput)).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'NOTHING_TO_BILL' });
    expect(inserts).toEqual([]);
  });

  it('refuses ENGAGEMENT_NOT_FOUND for another client engagement', async () => {
    recordingTx([[]]);
    await expect(createRoundDraft(draftInput)).resolves.toMatchObject({ status: 404, code: 'ENGAGEMENT_NOT_FOUND' });
  });

  it('refuses ROUND_ALREADY_INVOICED when a live invoice exists for the round', async () => {
    const { inserts } = recordingTx([[{ id: 'e1' }], [{ disputeRound: 2 }]]);
    await expect(createRoundDraft(draftInput)).resolves.toMatchObject({ status: 409, code: 'ROUND_ALREADY_INVOICED' });
    expect(inserts).toEqual([]);
  });

  it('maps the invoices_one_live_per_round violation to ROUND_ALREADY_INVOICED', async () => {
    dbMock.transaction.mockRejectedValue(Object.assign(new Error('dup'), { code: '23505', constraint: 'invoices_one_live_per_round' }));
    await expect(createRoundDraft(draftInput)).resolves.toMatchObject({ status: 409, code: 'ROUND_ALREADY_INVOICED' });
  });

  it('drafts at the frozen prices, binds each charge to its line, applies a credit, and audits', async () => {
    const { sets, inserts } = recordingTx([
      [{ id: 'e1' }],
      [],
      [verifiedCharge('c1', 15000), verifiedCharge('c2', 20000)],
      [{ chargeId: 'r1', creditorName: 'LVNV Funding', bureau: 'equifax', amountCents: 5000 }],
      [{ amountCents: 15000 }, { amountCents: 20000 }, { amountCents: -5000 }],
    ]);
    const result = await createRoundDraft(draftInput);
    expect(result).toMatchObject({ result: 'created', totalCents: 30000 });

    const [invoice, lines, audit] = inserts as [Record<string, unknown>, Array<Record<string, unknown>>, Record<string, unknown>];
    expect(invoice).toMatchObject({ status: 'draft', disputeRound: 2, amount: 30000, serviceEngagementId: 'e1', servicesRenderedEventId: null });
    expect(invoice).not.toHaveProperty('billingProfileId');
    expect(JSON.parse(invoice.servicesRendered as string)).toEqual({ round: 2, deletion_charge_ids: ['c1', 'c2'] });
    expect(lines.map((line) => [line.kind, line.amountCents, line.deletionChargeId])).toEqual([
      ['deletion', 15000, 'c1'],
      ['deletion', 20000, 'c2'],
      ['reinsertion_credit', -5000, 'r1'],
    ]);
    expect(lines.every((line) => line.invoiceId === invoice.id)).toBe(true);
    // Charges stay verified on a draft; only the line binding changes.
    expect(sets).toEqual([
      { invoiceLineItemId: lines[0].id, updatedAt: NOW },
      { invoiceLineItemId: lines[1].id, updatedAt: NOW },
      { creditLineItemId: lines[2].id, updatedAt: NOW },
    ]);
    expect(audit).toMatchObject({ action: 'round_invoice_drafted', invoiceId: invoice.id, performedById: 'staff-1', ipAddress: '1.2.3.4' });
  });

  it('carries a late charge from an issued round onto the next round draft', async () => {
    // Round 1 is already invoiced; c-late was verified in round 1 afterwards.
    const { inserts } = recordingTx([
      [{ id: 'e1' }],
      [{ disputeRound: 1 }],
      [verifiedCharge('c-late', 10000, 1), verifiedCharge('c2', 20000, 2)],
      [],
      [{ amountCents: 10000 }, { amountCents: 20000 }],
    ]);
    await expect(createRoundDraft(draftInput)).resolves.toMatchObject({ result: 'created', totalCents: 30000 });
    const lines = inserts[1] as Array<Record<string, unknown>>;
    expect(lines.map((line) => line.deletionChargeId)).toEqual(['c-late', 'c2']);
  });

  it('leaves an earlier round with no live invoice to its own draft', async () => {
    recordingTx([[{ id: 'e1' }], [], [verifiedCharge('c-r1', 10000, 1)], []]);
    await expect(createRoundDraft(draftInput)).resolves.toMatchObject({ code: 'NOTHING_TO_BILL' });
  });

  it('never drafts a reinsertion-flagged charge', async () => {
    recordingTx([[{ id: 'e1' }], [], [{ ...verifiedCharge('c1', 10000), reinsertionFlaggedAt: NOW }], []]);
    await expect(createRoundDraft(draftInput)).resolves.toMatchObject({ code: 'NOTHING_TO_BILL' });
  });

  it('rolls back when a charge cannot be bound to its line', async () => {
    recordingTx([[{ id: 'e1' }], [], [verifiedCharge('c1', 15000)], []], []);
    await expect(createRoundDraft(draftInput)).rejects.toThrow(/could not bind/);
  });

  it('rolls back when the written lines do not add up to the amount', async () => {
    recordingTx([[{ id: 'e1' }], [], [verifiedCharge('c1', 15000)], [], [{ amountCents: 14000 }]]);
    await expect(createRoundDraft(draftInput)).rejects.toThrow(/do not add up/);
  });
});

describe('issueRoundInvoice', () => {
  const issueInput = { invoiceId: 'inv-1', actorUserId: 'staff-1', ipAddress: '1.2.3.4', now: NOW };
  const draft = { id: 'inv-1', status: 'draft', disputeRound: 2, serviceEngagementId: 'e1' };
  const locked = { ...draft, clientId: 'client-1', amount: 15000, invoiceNumber: 'INV-2702-AAAA' };
  const line = { id: 'line-1', kind: 'deletion', amountCents: 15000, deletionChargeId: 'c1' };
  const boundCharge = { id: 'c1', status: 'verified', invoiceLineItemId: 'line-1', creditLineItemId: null, refundPaymentId: null, reinsertionFlaggedAt: null, serviceEngagementId: 'e1' };
  const creditLine = { id: 'line-2', kind: 'reinsertion_credit', amountCents: -5000, deletionChargeId: 'r1' };
  const openCredit = { id: 'r1', status: 'reversed', invoiceLineItemId: 'old', creditLineItemId: 'line-2', refundPaymentId: null, reinsertionFlaggedAt: null, serviceEngagementId: 'e1' };

  beforeEach(() => {
    vi.resetAllMocks();
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: 'x' });
    dbMock.select.mockReturnValue(queryChain([draft]));
    factsMock.loadPayableFacts.mockResolvedValue({ facts: { engagementId: 'e1' } });
    factsMock.lockEngagementBillingFacts.mockResolvedValue({ status: 'active', closureReason: null });
    readinessMock.decideInvoicePayable.mockReturnValue({ payable: true });
  });

  it('refuses NOT_DRAFT for an issued or non-round invoice', async () => {
    dbMock.select.mockReturnValue(queryChain([{ ...draft, status: 'pending' }]));
    await expect(issueRoundInvoice(issueInput)).resolves.toMatchObject({ status: 409, code: 'NOT_DRAFT' });
    dbMock.select.mockReturnValue(queryChain([{ ...draft, disputeRound: null }]));
    await expect(issueRoundInvoice(issueInput)).resolves.toMatchObject({ code: 'NOT_DRAFT' });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('refuses NOT_FOUND', async () => {
    dbMock.select.mockReturnValue(queryChain([]));
    await expect(issueRoundInvoice(issueInput)).resolves.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('loads facts for this invoice and refuses INVOICE_NOT_PAYABLE with blockers', async () => {
    readinessMock.decideInvoicePayable.mockReturnValue({ payable: false, blockers: [{ kind: 'no_services_rendered' }] });
    await expect(issueRoundInvoice(issueInput)).resolves.toEqual(expect.objectContaining({
      status: 409, code: 'INVOICE_NOT_PAYABLE', blockers: [{ kind: 'no_services_rendered' }],
    }));
    expect(factsMock.loadPayableFacts).toHaveBeenCalledWith('e1', NOW, 'inv-1');
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('refuses TOTAL_MISMATCH when the lines do not add up under lock', async () => {
    const { sets } = recordingTx([[locked], [{ ...line, amountCents: 14000 }]]);
    await expect(issueRoundInvoice(issueInput)).resolves.toMatchObject({ status: 409, code: 'TOTAL_MISMATCH' });
    expect(sets).toEqual([]);
  });

  it('refuses when the charge under lock is bound to another line', async () => {
    const { sets } = recordingTx([[locked], [line], [{ ...boundCharge, invoiceLineItemId: 'other' }]]);
    await expect(issueRoundInvoice(issueInput)).resolves.toMatchObject({ code: 'INVOICE_NOT_PAYABLE', blockers: [{ kind: 'pay_per_delete_line_unverified' }] });
    expect(sets).toEqual([]);
  });

  it('refuses to issue when a deletion charge is flagged as reinserted', async () => {
    const { sets } = recordingTx([[locked], [line], [{ ...boundCharge, reinsertionFlaggedAt: NOW }]]);
    await expect(issueRoundInvoice(issueInput)).resolves.toMatchObject({ status: 409, code: 'REINSERTION_FLAGGED' });
    expect(sets).toEqual([]);
  });

  it('issues with an open credit still bound to its line', async () => {
    recordingTx([[{ ...locked, amount: 10000 }], [line, creditLine], [boundCharge, openCredit]]);
    await expect(issueRoundInvoice(issueInput)).resolves.toEqual({ result: 'issued' });
  });

  it.each([
    ['no longer reversed', { status: 'invoiced' }],
    ['bound to another credit line', { creditLineItemId: 'other' }],
    ['already refunded', { refundPaymentId: 'pay-1' }],
  ])('refuses CREDIT_NOT_OPEN when the credited charge is %s', async (_label, change) => {
    const { sets } = recordingTx([[{ ...locked, amount: 10000 }], [line, creditLine], [boundCharge, { ...openCredit, ...change }]]);
    await expect(issueRoundInvoice(issueInput)).resolves.toMatchObject({ status: 409, code: 'CREDIT_NOT_OPEN' });
    expect(sets).toEqual([]);
  });

  it('re-decides with the locked line facts', async () => {
    recordingTx([[locked], [line], [boundCharge]]);
    readinessMock.decideInvoicePayable
      .mockReturnValueOnce({ payable: true })
      .mockReturnValueOnce({ payable: false, blockers: [{ kind: 'pay_per_delete_line_unverified' }] });
    await expect(issueRoundInvoice(issueInput)).resolves.toMatchObject({ code: 'INVOICE_NOT_PAYABLE' });
    expect(readinessMock.decideInvoicePayable).toHaveBeenLastCalledWith(expect.objectContaining({
      invoiceLines: [{ lineId: 'line-1', kind: 'deletion', chargeStatus: 'verified', chargeInvoiceLineItemId: 'line-1', chargeEngagementId: 'e1' }],
    }));
  });

  it('re-decides with the engagement row read under its shared lock, so a cancellation committed since the first read blocks the issue', async () => {
    const { sets } = recordingTx([[locked], [line], [boundCharge]]);
    factsMock.lockEngagementBillingFacts.mockResolvedValue({ status: 'closed', closureReason: 'cancelled_by_client' });
    readinessMock.decideInvoicePayable.mockImplementation((facts: { engagement?: { closureReason?: string | null } }) => (
      facts.engagement?.closureReason === 'cancelled_by_client'
        ? { payable: false, blockers: [{ kind: 'engagement_cancelled_by_client' }] }
        : { payable: true }));

    await expect(issueRoundInvoice(issueInput)).resolves.toMatchObject({ result: 'rejected', code: 'INVOICE_NOT_PAYABLE', blockers: [{ kind: 'engagement_cancelled_by_client' }] });
    expect(factsMock.lockEngagementBillingFacts).toHaveBeenCalledWith(expect.anything(), 'e1');
    expect(sets).toEqual([]);
  });

  it('locks in the order invoice, engagement (shared), then lines and charges', async () => {
    const { tx } = recordingTx([[locked], [line], [boundCharge]]);
    await issueRoundInvoice(issueInput);
    const chain = (index: number) => tx.select.mock.results[index].value as Record<string, ReturnType<typeof vi.fn>>;
    const invoiceLock = chain(0).for.mock.invocationCallOrder[0];
    const engagementLock = factsMock.lockEngagementBillingFacts.mock.invocationCallOrder[0];
    const linesRead = chain(1).where.mock.invocationCallOrder[0];
    const chargeLock = chain(2).for.mock.invocationCallOrder[0];
    expect(chain(0).for).toHaveBeenCalledWith('update');
    expect(chain(2).for).toHaveBeenCalledWith('update');
    expect(invoiceLock).toBeLessThan(engagementLock);
    expect(engagementLock).toBeLessThan(linesRead);
    expect(engagementLock).toBeLessThan(chargeLock);
  });

  it('refuses a cancelled engagement before locking any charge', async () => {
    const { tx } = recordingTx([[locked], [line], [boundCharge]]);
    factsMock.lockEngagementBillingFacts.mockResolvedValue(null);
    await expect(issueRoundInvoice(issueInput)).resolves.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(tx.select).toHaveBeenCalledTimes(1);
  });

  it('issues: sets pending and issuedAt, moves charges to invoiced, audits, then emails', async () => {
    const { sets, inserts } = recordingTx([[locked], [line], [boundCharge]]);
    await expect(issueRoundInvoice(issueInput)).resolves.toEqual({ result: 'issued' });
    expect(sets).toEqual([
      { status: 'pending', issuedAt: NOW, updatedAt: NOW },
      { status: 'invoiced', updatedAt: NOW },
    ]);
    expect(inserts).toEqual([
      expect.objectContaining({ action: 'deletion_charge_invoiced', performedById: 'staff-1', ipAddress: '1.2.3.4' }),
      expect.objectContaining({ action: 'round_invoice_issued', performedById: 'staff-1', ipAddress: '1.2.3.4' }),
    ]);
    expect(emailMock.triggerAutomation).toHaveBeenCalledWith('invoice_issued', 'client-1', { invoice_number: 'INV-2702-AAAA', amount: '$150.00', earliest_collection_date: '2027-02-11' }, { invoice_id: 'inv-1' });
  });

  /** Records rows written outside the issue transaction (the notice proof row). */
  function noticeInserts() {
    const rows: Array<Record<string, unknown>> = [];
    dbMock.insert.mockImplementation(() => {
      const chain = queryChain(undefined);
      chain.values.mockImplementation((values: Record<string, unknown>) => { rows.push(values); return chain; });
      return chain;
    });
    return rows;
  }

  it('records the notice and the date it promised once the email is sent', async () => {
    recordingTx([[locked], [line], [boundCharge]]);
    const rows = noticeInserts();
    emailMock.triggerAutomation.mockResolvedValue(1);
    await expect(issueRoundInvoice(issueInput)).resolves.toEqual({ result: 'issued' });
    expect(rows).toEqual([expect.objectContaining({
      clientId: 'client-1', invoiceId: 'inv-1', action: 'invoice_notice_sent', performedById: 'staff-1', ipAddress: '1.2.3.4', createdAt: NOW,
    })]);
    expect(JSON.parse(rows[0].details as string)).toEqual({ earliest_collection_date: '2027-02-11', hold_days: 10 });
  });

  it('records no notice when no email was sent', async () => {
    recordingTx([[locked], [line], [boundCharge]]);
    const rows = noticeInserts();
    emailMock.triggerAutomation.mockResolvedValue(0);
    await expect(issueRoundInvoice(issueInput)).resolves.toEqual({ result: 'issued' });
    expect(rows).toEqual([]);
  });

  it('still reports issued when the payments config cannot be read, and records no notice', async () => {
    recordingTx([[locked], [line], [boundCharge]]);
    const rows = noticeInserts();
    configMock.getPaymentsConfig.mockRejectedValue(new Error('config down'));
    await expect(issueRoundInvoice(issueInput)).resolves.toEqual({ result: 'issued' });
    expect(emailMock.triggerAutomation).not.toHaveBeenCalled();
    expect(rows).toEqual([]);
    expect(logMock).toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
  });

  it('still reports issued when the email fails, and records no notice', async () => {
    recordingTx([[locked], [line], [boundCharge]]);
    const rows = noticeInserts();
    emailMock.triggerAutomation.mockRejectedValue(new Error('smtp down'));
    await expect(issueRoundInvoice(issueInput)).resolves.toEqual({ result: 'issued' });
    expect(rows).toEqual([]);
    expect(logMock).toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
  });
});
