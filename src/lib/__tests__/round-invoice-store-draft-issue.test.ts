vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { decrypt, isCiphertextValue } from '@/lib/encryption';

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

import { createLateRemovalsDraft, createRoundDraft, issueRoundInvoice, listRoundInvoices, releaseChargesForVoidedInvoice } from '@/lib/round-invoice-store';
import { loadIssuedRounds, loadLiveInvoicedRounds } from '@/lib/round-invoice-rounds';

const renderedWhere = (chain: ReturnType<typeof queryChain>) => new PgDialect().sqlToQuery(chain.where.mock.calls[0][0] as SQL);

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
  const line = { id: 'line-1', kind: 'deletion', description: 'Collection deleted — Acme (Experian)', amountCents: 15000, deletionChargeId: 'c1' };
  const boundCharge = { id: 'c1', status: 'verified', invoiceLineItemId: 'line-1', creditLineItemId: null, refundPaymentId: null, reinsertionFlaggedAt: null, serviceEngagementId: 'e1' };
  const creditLine = { id: 'line-2', kind: 'reinsertion_credit', description: 'Credit: Acme reappeared on Experian', amountCents: -5000, deletionChargeId: 'r1' };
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

  it('issues a late-removals draft (negative disputeRound) with null-safe audit details and sends the client email', async () => {
    const lateDraft = { ...draft, disputeRound: -1 };
    const lateLocked = { ...locked, disputeRound: -1 };
    dbMock.select.mockReturnValue(queryChain([lateDraft]));
    const { sets, inserts } = recordingTx([[lateLocked], [line], [boundCharge]]);
    await expect(issueRoundInvoice(issueInput)).resolves.toEqual({ result: 'issued' });
    expect(sets).toEqual([
      { status: 'pending', issuedAt: NOW, updatedAt: NOW },
      { status: 'invoiced', updatedAt: NOW },
    ]);
    const issuedAudit = inserts.find((row) => (row as Record<string, unknown>).action === 'round_invoice_issued') as Record<string, unknown>;
    expect(JSON.parse(issuedAudit.details as string)).toMatchObject({
      dispute_round: null,
      late_removals: true,
    });
    expect(emailMock.triggerAutomation).toHaveBeenCalledWith(
      'invoice_issued',
      'client-1',
      { invoice_number: 'INV-2702-AAAA', amount: '$150.00', earliest_collection_date: '2027-02-11' },
      { invoice_id: 'inv-1' },
    );
  });
});

describe('round-invoice-rounds loaders', () => {
  it('loadLiveInvoicedRounds filters out negative rounds in SQL and code', async () => {
    const chain = queryChain([{ disputeRound: 1 }, { disputeRound: -1 }, { disputeRound: 3 }, { disputeRound: null }]);
    const reader = { select: vi.fn().mockReturnValue(chain) };
    const rounds = await loadLiveInvoicedRounds(reader as never, 'e1');
    expect([...rounds].sort((a, b) => a - b)).toEqual([1, 3]);
    const where = renderedWhere(chain);
    expect(where.sql).toContain('"invoices"."dispute_round" > $');
    expect(where.params).toContain(0);
    expect(where.params).toContain('void');
  });

  it('loadIssuedRounds returns only positive rounds whose invoice is neither draft nor void', async () => {
    const chain = queryChain([
      { disputeRound: 1, status: 'pending' },
      { disputeRound: 2, status: 'paid' },
      { disputeRound: 3, status: 'draft' },
      { disputeRound: 4, status: 'void' },
      { disputeRound: -1, status: 'paid' },
    ]);
    const reader = { select: vi.fn().mockReturnValue(chain) };
    const rounds = await loadIssuedRounds(reader as never, 'e1');
    expect([...rounds].sort((a, b) => a - b)).toEqual([1, 2]);
    const where = renderedWhere(chain);
    expect(where.sql).toContain('"invoices"."dispute_round" > $');
    expect(where.params).toContain('draft');
    expect(where.params).toContain('void');
  });
});

describe('createLateRemovalsDraft', () => {
  const lateInput = { clientId: 'client-1', engagementId: 'e1', actorUserId: 'staff-1', ipAddress: '1.2.3.4', now: NOW };

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('drafts late charges from two issued rounds and excludes flagged, already-billed, and non-issued-round charges', async () => {
    const { tx, sets, inserts } = recordingTx([
      [{ id: 'e1' }],
      [], // no prior late invoices
      [{ disputeRound: 1, status: 'paid' }, { disputeRound: 3, status: 'pending' }, { disputeRound: 2, status: 'draft' }, { disputeRound: 4, status: 'void' }],
      [
        verifiedCharge('c-r1', 15000, 1),
        verifiedCharge('c-r3', 20000, 3),
        // Excluded by isBillableLate even if returned by a loose mock:
        verifiedCharge('c-draft-round', 9000, 2),
        verifiedCharge('c-void-round', 9000, 4),
        verifiedCharge('c-uninvoiced', 9000, 5),
        { ...verifiedCharge('c-flagged', 9000, 1), reinsertionFlaggedAt: NOW },
        { ...verifiedCharge('c-billed', 9000, 1), invoiceLineItemId: 'line-x' },
      ],
      [], // open credits
      [{ amountCents: 15000 }, { amountCents: 20000 }],
    ]);

    const result = await createLateRemovalsDraft(lateInput);
    expect(result).toMatchObject({ result: 'created', totalCents: 35000 });

    // Candidate charge query scopes by engagement AND client, and locks FOR UPDATE.
    const chargeChain = tx.select.mock.results[3].value as ReturnType<typeof queryChain>;
    const chargeWhere = renderedWhere(chargeChain);
    expect(chargeWhere.sql).toContain('"deletion_charges"."service_engagement_id" = $');
    expect(chargeWhere.sql).toContain('"deletion_charges"."client_id" = $');
    expect(chargeWhere.params).toEqual(expect.arrayContaining(['e1', 'client-1']));
    expect(chargeChain.for).toHaveBeenCalledWith('update');

    const [invoice, lines, audit] = inserts as [Record<string, unknown>, Array<Record<string, unknown>>, Record<string, unknown>];
    expect(invoice).toMatchObject({
      status: 'draft',
      disputeRound: -1,
      amount: 35000,
      serviceEngagementId: 'e1',
    });
    expect(isCiphertextValue(invoice.description)).toBe(true);
    expect(decrypt(String(invoice.description))).toBe('Removals verified after their round was billed');
    expect(JSON.parse(invoice.servicesRendered as string)).toEqual({
      late_removals: true,
      deletion_charge_ids: ['c-r1', 'c-r3'],
    });
    expect(lines.map((l) => [l.kind, l.amountCents, l.deletionChargeId])).toEqual([
      ['deletion', 15000, 'c-r1'],
      ['deletion', 20000, 'c-r3'],
    ]);
    expect(sets).toEqual([
      { invoiceLineItemId: lines[0].id, updatedAt: NOW },
      { invoiceLineItemId: lines[1].id, updatedAt: NOW },
    ]);
    expect(audit).toMatchObject({ action: 'round_invoice_drafted', invoiceId: invoice.id, performedById: 'staff-1', ipAddress: '1.2.3.4' });
    expect(JSON.parse(audit.details as string)).toMatchObject({
      dispute_round: null,
      late_removals: true,
      charge_rounds: [1, 3],
      deletion_charge_ids: ['c-r1', 'c-r3'],
    });
  });

  it('applies open credits while keeping the total strictly above zero', async () => {
    const { inserts } = recordingTx([
      [{ id: 'e1' }],
      [],
      [{ disputeRound: 1, status: 'paid' }],
      [verifiedCharge('c1', 15000, 1)],
      [
        { chargeId: 'cr1', creditorName: 'LVNV Funding', bureau: 'equifax', amountCents: 10000 },
        { chargeId: 'cr2', creditorName: 'Portfolio', bureau: 'transunion', amountCents: 5000 }, // would bring total to 0 -> skipped
      ],
      [{ amountCents: 15000 }, { amountCents: -10000 }],
    ]);

    const result = await createLateRemovalsDraft(lateInput);
    expect(result).toMatchObject({ result: 'created', totalCents: 5000 });
    const lines = inserts[1] as Array<Record<string, unknown>>;
    expect(lines.map((l) => [l.kind, l.amountCents, l.deletionChargeId])).toEqual([
      ['deletion', 15000, 'c1'],
      ['reinsertion_credit', -10000, 'cr1'],
    ]);
  });

  it('refuses LATE_INVOICE_DRAFT_EXISTS while another late-removals invoice is still a draft', async () => {
    const { inserts } = recordingTx([
      [{ id: 'e1' }],
      [{ disputeRound: -1, status: 'draft' }],
    ]);
    await expect(createLateRemovalsDraft(lateInput)).resolves.toMatchObject({
      result: 'rejected',
      status: 409,
      code: 'LATE_INVOICE_DRAFT_EXISTS',
    });
    expect(inserts).toEqual([]);
  });

  it('allows a second late invoice after the first is issued and picks the next negative number including voided ones', async () => {
    const { inserts } = recordingTx([
      [{ id: 'e1' }],
      [{ disputeRound: -1, status: 'paid' }, { disputeRound: -2, status: 'void' }],
      [{ disputeRound: 1, status: 'paid' }],
      [verifiedCharge('c-new', 12000, 1)],
      [],
      [{ amountCents: 12000 }],
    ]);
    const result = await createLateRemovalsDraft(lateInput);
    expect(result).toMatchObject({ result: 'created', totalCents: 12000 });
    expect((inserts[0] as Record<string, unknown>).disputeRound).toBe(-3);
  });

  it('refuses NOTHING_TO_BILL when no verified charge belongs to an issued round', async () => {
    const { inserts } = recordingTx([
      [{ id: 'e1' }],
      [],
      [{ disputeRound: 1, status: 'draft' }, { disputeRound: 2, status: 'void' }],
      [verifiedCharge('c-r1', 15000, 1), verifiedCharge('c-r2', 15000, 2)],
      [],
    ]);
    await expect(createLateRemovalsDraft(lateInput)).resolves.toMatchObject({
      result: 'rejected',
      status: 409,
      code: 'NOTHING_TO_BILL',
    });
    expect(inserts).toEqual([]);
  });

  it('supports void-and-rebill: voiding a late draft releases the charge so a new late draft can bill it with the next number', async () => {
    // 1. Void the first late draft (-1): charge returns to verified + invoiceLineItemId: null.
    const voidSelects = [
      [{ id: 'line-1', kind: 'deletion', deletionChargeId: 'c-late' }],
      [],
      [{ id: 'c-late', clientId: 'client-1', status: 'verified', invoiceLineItemId: 'line-1', creditLineItemId: null, reinsertionFlaggedAt: null }],
    ];
    const voidRec = recordingTx(voidSelects);
    await releaseChargesForVoidedInvoice(voidRec.tx as never, 'inv-late-1', NOW);
    expect(voidRec.sets).toEqual([{ status: 'verified', invoiceLineItemId: null, updatedAt: NOW }]);

    // 2. Re-bill as a new late draft: -1 is void so new draft gets -2 and bills c-late again.
    const rebillRec = recordingTx([
      [{ id: 'e1' }],
      [{ disputeRound: -1, status: 'void' }],
      [{ disputeRound: 1, status: 'paid' }],
      [verifiedCharge('c-late', 15000, 1)],
      [],
      [{ amountCents: 15000 }],
    ]);
    const rebilled = await createLateRemovalsDraft(lateInput);
    expect(rebilled).toMatchObject({ result: 'created', totalCents: 15000 });
    expect((rebillRec.inserts[0] as Record<string, unknown>).disputeRound).toBe(-2);
  });

  it('does not let round 2 normal draft bill a late charge already bound to a late invoice', async () => {
    // Round 1 is live, c-late is already bound to the late invoice (invoiceLineItemId set), c2 is round 2's own charge.
    const { inserts } = recordingTx([
      [{ id: 'e1' }],
      [{ disputeRound: 1 }, { disputeRound: -1 }],
      [{ ...verifiedCharge('c-late', 10000, 1), invoiceLineItemId: 'late-line-1' }, verifiedCharge('c2', 20000, 2)],
      [],
      [{ amountCents: 20000 }],
    ]);
    const result = await createRoundDraft({ ...draftInput, round: 2 });
    expect(result).toMatchObject({ result: 'created', totalCents: 20000 });
    const lines = inserts[1] as Array<Record<string, unknown>>;
    expect(lines.map((l) => l.deletionChargeId)).toEqual(['c2']);
  });
});

describe('listRoundInvoices', () => {
  beforeEach(() => vi.resetAllMocks());

  it('sanitizes negative disputeRound to null with lateRemovals: true', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([
        { id: 'inv-late', invoiceNumber: 'INV-L1', serviceEngagementId: 'e1', disputeRound: -1, status: 'draft', amountCents: 15000, issuedAt: null, createdAt: NOW },
        { id: 'inv-r1', invoiceNumber: 'INV-R1', serviceEngagementId: 'e1', disputeRound: 1, status: 'paid', amountCents: 20000, issuedAt: NOW, createdAt: NOW },
      ]))
      .mockReturnValueOnce(queryChain([]));

    const rows = await listRoundInvoices('client-1');
    expect(rows[0]).toMatchObject({ id: 'inv-late', disputeRound: null, lateRemovals: true });
    expect(rows[1]).toMatchObject({ id: 'inv-r1', disputeRound: 1, lateRemovals: false });
  });
});
