import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { LoadedPayableFacts } from '@/lib/billing-facts';
import { gateRecordsFor, queryChain } from '@/__tests__/fixtures/compliance-gate';
import { decrypt, isCiphertextValue } from '@/lib/encryption';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  transaction: vi.fn(),
}));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const loadPayableFactsMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/billing-facts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing-facts')>()),
  loadPayableFacts: loadPayableFactsMock,
}));

const now = new Date('2026-04-01T12:00:00.000Z');
const context = { params: Promise.resolve({ id: 'invoice-1' }) };

const storedInvoice = {
  id: 'invoice-1',
  clientId: 'client-1',
  amount: 10000,
  status: 'pending',
  paidAt: null,
  paymentMethod: null,
  refundedAt: null,
  refundReason: null,
};

function payableFacts(salesChannel: 'online' | null): LoadedPayableFacts {
  const gateRecords = gateRecordsFor();
  return {
    clientId: 'client-1',
    gateRecords,
    facts: {
      blockingGateChecks: [],
      hasServicesRenderedEvent: true,
      // A restoration invoice is collectable once every deletion line is verified (ADR 0006).
      invoiceLines: [{ lineId: 'line-1', kind: 'deletion', chargeStatus: 'invoiced', chargeInvoiceLineItemId: 'line-1', chargeEngagementId: 'engagement-1' }],
      serviceType: 'credit_restoration',
      engagementId: 'engagement-1',
      engagement: {
        status: 'active',
        closureReason: null,
        salesChannel,
        servicePeriodEndsAt: null,
        resultsAchievedAt: null,
        resultsVerificationReportDate: null,
        resultsVerifiedAt: null,
      },
      now,
    },
  };
}

function setupLedger(options: { invoice?: Record<string, unknown>; entries?: unknown[]; voidSelects?: unknown[][] } = {}) {
  const invoice = { ...storedInvoice, ...options.invoice };
  dbMock.select.mockReturnValueOnce(queryChain([{ id: invoice.id, serviceEngagementId: 'engagement-1' }]));
  const ledgerInsert = queryChain(undefined);
  const auditInsert = queryChain(undefined);
  const invoiceUpdate = queryChain(undefined);
  const tx = {
    select: vi.fn()
      .mockReturnValueOnce(queryChain([invoice]))
      .mockReturnValueOnce(queryChain(options.entries ?? []))
      // A void then reads the invoice lines (and each line's charge) to release them.
      .mockImplementation(() => queryChain([])),
    insert: vi.fn(),
    update: vi.fn().mockReturnValue(invoiceUpdate),
  };
  for (const rows of options.voidSelects ?? []) tx.select.mockReturnValueOnce(queryChain(rows));
  dbMock.transaction.mockImplementationOnce(async (callback: (executor: typeof tx) => Promise<unknown>) => callback(tx));
  return { tx, ledgerInsert, auditInsert, invoiceUpdate };
}

function postPayment(body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/workspace/billing/invoices/invoice-1/payments', {
    method: 'POST',
    headers: { 'x-forwarded-for': '10.0.0.5, 10.0.0.1' },
    body: JSON.stringify(body),
  });
}

const payment = {
  kind: 'payment',
  method: 'zelle',
  amountCents: 10000,
  reference: 'ZL-778',
  receivedAt: '2026-03-30T00:00:00.000Z',
  notes: null,
};

describe('POST /api/workspace/billing/invoices/[id]/payments', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 'staff@example.com', role: 'staff' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['attempt:att-1', '  Attempt:att-1', 'ATTEMPT:'])('rejects the reserved attempt reference %j with 400 RESERVED_REFERENCE before touching the ledger', async (reference) => {
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
    const response = await POST(postPayment({ ...payment, reference }), context);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'RESERVED_REFERENCE' });
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('records a full payment, marks the invoice paid and writes the audit row', async () => {
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
    loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
    const { tx, ledgerInsert, auditInsert, invoiceUpdate } = setupLedger();
    tx.insert.mockReturnValueOnce(ledgerInsert).mockReturnValueOnce(auditInsert);

    const response = await POST(postPayment(payment), context);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(requireCapabilityMock).toHaveBeenCalledWith('billing:client');
    expect(loadPayableFactsMock).toHaveBeenCalledWith(expect.any(String), now, storedInvoice.id);
    expect(body).toEqual({
      entry_id: expect.any(String),
      status: 'paid',
      paid_cents: 10000,
      refunded_cents: 0,
      net_paid_cents: 10000,
      balance_cents: 0,
    });
    expect(ledgerInsert.values).toHaveBeenCalledWith(expect.objectContaining({
      id: body.entry_id,
      invoiceId: 'invoice-1',
      clientId: 'client-1',
      kind: 'payment',
      method: 'zelle',
      amountCents: 10000,
      reference: 'ZL-778',
      receivedAt: new Date('2026-03-30T00:00:00.000Z'),
      recordedById: 'staff-1',
    }));
    expect(invoiceUpdate.set).toHaveBeenCalledWith({
      status: 'paid',
      paidAt: new Date('2026-03-30T00:00:00.000Z'),
      paymentMethod: 'zelle',
      refundedAt: null,
      refundAmount: null,
      refundReason: null,
      updatedAt: now,
    });
    const audit = auditInsert.values.mock.calls[0][0] as { action: string; ipAddress: string; details: string };
    expect(audit.action).toBe('payment_recorded');
    expect(audit.ipAddress).toBe('10.0.0.5');
    expect(JSON.parse(audit.details)).toMatchObject({ previous_status: 'pending', status: 'paid', net_paid_cents: 10000 });
  });

  it('refuses a payment while the invoice is not payable and writes nothing', async () => {
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
    loadPayableFactsMock.mockResolvedValue(payableFacts(null));
    const { tx } = setupLedger();

    const response = await POST(postPayment(payment), context);
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toEqual({
      error: 'This invoice is not payable yet',
      code: 'INVOICE_NOT_PAYABLE',
      blockers: [{
        kind: 'sales_channel_unknown',
        message: 'Record how this sale was made (telemarketing, online or in person) before invoicing.',
      }],
    });
    expect(tx.insert).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('refuses a payment above the remaining balance', async () => {
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
    loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
    const { tx } = setupLedger({ entries: [{ kind: 'payment', amountCents: 6000, receivedAt: new Date('2026-03-01T00:00:00.000Z') }] });

    const response = await POST(postPayment({ ...payment, amountCents: 4001 }), context);

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('AMOUNT_EXCEEDS_BALANCE');
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('records a partial refund and returns the invoice to pending', async () => {
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
    loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
    const { tx, ledgerInsert, auditInsert, invoiceUpdate } = setupLedger({
      invoice: { status: 'paid', paidAt: new Date('2026-03-01T00:00:00.000Z'), paymentMethod: 'check' },
      entries: [{ kind: 'payment', amountCents: 10000, receivedAt: new Date('2026-03-01T00:00:00.000Z') }],
    });
    tx.insert.mockReturnValueOnce(ledgerInsert).mockReturnValueOnce(auditInsert);

    const response = await POST(postPayment({ ...payment, kind: 'refund', method: 'check', amountCents: 2500, notes: 'Goodwill' }), context);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ status: 'pending', net_paid_cents: 7500, balance_cents: 2500, refunded_cents: 2500 });
    expect(invoiceUpdate.set).toHaveBeenCalledWith(expect.objectContaining({
      status: 'pending',
      paidAt: null,
      paymentMethod: 'check',
      refundedAt: new Date('2026-03-30T00:00:00.000Z'),
      refundAmount: 2500,
      updatedAt: now,
    }));
    const updatedInvoice = invoiceUpdate.set.mock.calls[0][0] as { refundReason: string };
    expect(isCiphertextValue(updatedInvoice.refundReason)).toBe(true);
    expect(decrypt(updatedInvoice.refundReason)).toBe('Goodwill');
    expect((auditInsert.values.mock.calls[0][0] as { action: string }).action).toBe('refund_recorded');
  });

  it('settles the open reinsertion credits of an invoice refunded in full, in the same transaction', async () => {
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
    loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
    const { tx, ledgerInsert, auditInsert, invoiceUpdate } = setupLedger({
      invoice: { status: 'paid', paidAt: new Date('2026-03-01T00:00:00.000Z'), paymentMethod: 'check' },
      entries: [{ kind: 'payment', amountCents: 10000, receivedAt: new Date('2026-03-01T00:00:00.000Z') }],
      voidSelects: [
        [], // no reversed charge of this invoice is credited elsewhere
        [{ id: 'line-1', deletionChargeId: 'dc-1' }],
        [], // id-ordered charge pre-lock
        [{ id: 'dc-1', clientId: 'client-1', status: 'reversed', invoiceLineItemId: 'line-1', creditLineItemId: null, refundPaymentId: null }],
      ],
    });
    const settleAudit = queryChain(undefined);
    const chargeUpdate = queryChain([{ id: 'dc-1' }]);
    tx.insert.mockReturnValueOnce(ledgerInsert).mockReturnValueOnce(auditInsert).mockReturnValueOnce(settleAudit);
    tx.update.mockReturnValueOnce(invoiceUpdate).mockReturnValueOnce(chargeUpdate);

    const response = await POST(postPayment({ ...payment, kind: 'refund', method: 'check', amountCents: 10000, notes: 'Reinserted' }), context);

    expect(response.status).toBe(200);
    const refundId = (ledgerInsert.values.mock.calls[0][0] as { id: string }).id;
    expect(chargeUpdate.set).toHaveBeenCalledWith(expect.objectContaining({ refundPaymentId: refundId }));
    expect(settleAudit.values.mock.calls[0][0]).toMatchObject({ action: 'reinsertion_credit_settled_by_refund', invoiceId: 'invoice-1', performedById: 'staff-1' });
  });

  describe('refunds while a reinsertion credit is still open', () => {
    // Invoice A: $200, paid in full. Its charge c1 ($100) was reversed; its credit is open (on no invoice yet).
    const paidA = {
      invoice: { amount: 20000, status: 'paid', paidAt: new Date('2026-03-01T00:00:00.000Z'), paymentMethod: 'check' },
      entries: [{ kind: 'payment', amountCents: 20000, receivedAt: new Date('2026-03-01T00:00:00.000Z') }],
    };
    const openCredit = [[{ id: 'dc-1', amountCents: 10000, creditLineItemId: null }]];

    it('rejects a partial refund that reaches the open credit ($150)', async () => {
      const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
      loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
      const { tx } = setupLedger({ ...paidA, voidSelects: openCredit });
      const response = await POST(postPayment({ ...payment, kind: 'refund', method: 'check', amountCents: 15000, notes: 'Refund' }), context);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ code: 'REFUND_EXCEEDS_UNCREDITED' });
      expect(tx.insert).not.toHaveBeenCalled();
    });

    it('allows a refund of the uncommitted amount ($100), leaving the credit for settle_by_refund', async () => {
      const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
      loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
      const { tx, ledgerInsert, auditInsert } = setupLedger({ ...paidA, voidSelects: openCredit });
      tx.insert.mockReturnValueOnce(ledgerInsert).mockReturnValueOnce(auditInsert);
      const response = await POST(postPayment({ ...payment, kind: 'refund', method: 'check', amountCents: 10000, notes: 'Refund' }), context);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ net_paid_cents: 10000 });
      // Not refunded in full, so the open credit is not consumed here.
      expect(tx.update).toHaveBeenCalledTimes(1);
    });

    it('allows a full refund, which settles the open credit in the same transaction', async () => {
      const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
      loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
      const { tx, ledgerInsert, auditInsert, invoiceUpdate } = setupLedger({
        ...paidA,
        voidSelects: [
          ...openCredit,
          [{ id: 'line-1', deletionChargeId: 'dc-1' }],
          [], // id-ordered charge pre-lock
          [{ id: 'dc-1', clientId: 'client-1', status: 'reversed', invoiceLineItemId: 'line-1', creditLineItemId: null, refundPaymentId: null }],
        ],
      });
      const settleAudit = queryChain(undefined);
      const chargeUpdate = queryChain([{ id: 'dc-1' }]);
      tx.insert.mockReturnValueOnce(ledgerInsert).mockReturnValueOnce(auditInsert).mockReturnValueOnce(settleAudit);
      tx.update.mockReturnValueOnce(invoiceUpdate).mockReturnValueOnce(chargeUpdate);
      const response = await POST(postPayment({ ...payment, kind: 'refund', method: 'check', amountCents: 20000, notes: 'Refund' }), context);
      expect(response.status).toBe(200);
      expect(chargeUpdate.set).toHaveBeenCalledWith(expect.objectContaining({ refundPaymentId: expect.any(String) }));
    });

    it('locks every reversed charge of the invoice, open or applied, so a concurrent draft cannot apply a credit meanwhile', async () => {
      const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
      loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
      const { tx } = setupLedger({ ...paidA, voidSelects: openCredit });
      await POST(postPayment({ ...payment, kind: 'refund', method: 'check', amountCents: 15000, notes: 'Refund' }), context);
      const chargeRead = tx.select.mock.results[2].value as { for: ReturnType<typeof vi.fn> };
      expect(chargeRead.for).toHaveBeenCalledWith('update');
    });

    it('rejects a full refund when part of it is already credited on another invoice', async () => {
      const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
      loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
      setupLedger({ ...paidA, voidSelects: [[{ id: 'dc-1', amountCents: 10000, creditLineItemId: 'b-line' }], [{ id: 'b-line', status: 'pending' }]] });
      const response = await POST(postPayment({ ...payment, kind: 'refund', method: 'check', amountCents: 20000, notes: 'Refund' }), context);
      expect(response.status).toBe(409);
    });
  });

  describe('refunds of money already credited for a reinserted deletion', () => {
    // Invoice A: $200, paid in full. Its charge c1 ($100) was reversed and credited on issued invoice B.
    const paidA = {
      invoice: { amount: 20000, status: 'paid', paidAt: new Date('2026-03-01T00:00:00.000Z'), paymentMethod: 'check' },
      entries: [{ kind: 'payment', amountCents: 20000, receivedAt: new Date('2026-03-01T00:00:00.000Z') }],
    };
    const creditedOnB = [
      [{ id: 'dc-1', amountCents: 10000, creditLineItemId: 'b-credit-line' }],
      [{ id: 'b-credit-line', status: 'pending' }],
    ];

    it.each([20000, 15000])('rejects a refund of %i cents that reaches the credited amount', async (amountCents) => {
      const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
      loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
      const { tx } = setupLedger({ ...paidA, voidSelects: creditedOnB });
      const response = await POST(postPayment({ ...payment, kind: 'refund', method: 'check', amountCents, notes: 'Refund' }), context);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ code: 'REFUND_EXCEEDS_UNCREDITED' });
      expect(tx.insert).not.toHaveBeenCalled();
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('allows a refund within the uncredited remainder', async () => {
      const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
      loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
      const { tx, ledgerInsert, auditInsert } = setupLedger({ ...paidA, voidSelects: creditedOnB });
      tx.insert.mockReturnValueOnce(ledgerInsert).mockReturnValueOnce(auditInsert);
      const response = await POST(postPayment({ ...payment, kind: 'refund', method: 'check', amountCents: 10000, notes: 'Refund' }), context);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ net_paid_cents: 10000 });
    });

    it('treats a credit whose invoice was voided as open again', async () => {
      const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
      loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
      setupLedger({ ...paidA, voidSelects: [creditedOnB[0], [{ id: 'b-credit-line', status: 'void' }]] });
      const rejected = await POST(postPayment({ ...payment, kind: 'refund', method: 'check', amountCents: 15000, notes: 'Refund' }), context);
      expect(rejected.status).toBe(409);
      const { tx, ledgerInsert, auditInsert } = setupLedger({ ...paidA, voidSelects: [creditedOnB[0], [{ id: 'b-credit-line', status: 'void' }]] });
      tx.insert.mockReturnValueOnce(ledgerInsert).mockReturnValueOnce(auditInsert);
      const allowed = await POST(postPayment({ ...payment, kind: 'refund', method: 'check', amountCents: 10000, notes: 'Refund' }), context);
      expect(allowed.status).toBe(200);
    });
  });

  describe('while a bank payment attempt is in flight', () => {
    const inFlight = (status: 'pending' | 'submitted') => ({ voidSelects: [[{ id: 'att-1', status }]] });

    it.each(['pending', 'submitted'] as const)('refuses a manual payment with ATTEMPT_IN_FLIGHT while the attempt is %s', async (status) => {
      const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
      loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
      const { tx } = setupLedger(inFlight(status));
      const response = await POST(postPayment({ ...payment, amountCents: 5000 }), context);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: 'A bank payment attempt is in flight for this invoice. Cancel or finish it first',
        code: 'ATTEMPT_IN_FLIGHT',
      });
      expect(tx.insert).not.toHaveBeenCalled();
      expect(tx.update).not.toHaveBeenCalled();
      // The attempt read happens under the invoice lock, in the same transaction.
      expect((tx.select.mock.results[0].value as { for: ReturnType<typeof vi.fn> }).for).toHaveBeenCalledWith('update');
    });

    // The `attempt:` prefix is reserved for the attempt's own settle, so these go through the ledger command directly
    // (the manual route refuses the prefix before it gets here).
    const ledgerCommand = (reference: string) => ({
      invoiceId: 'invoice-1',
      command: { type: 'record_payment' as const, method: 'check' as const, amountCents: 10000, receivedAt: new Date('2026-03-30T00:00:00.000Z'), reference, notes: null },
      actorUserId: 'staff-1',
      ipAddress: null,
      now,
    });

    it('lets the deposited attempt settle through its own attempt reference', async () => {
      const { applyLedgerCommand } = await import('@/lib/billing-store');
      loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
      const { tx, ledgerInsert, auditInsert } = setupLedger(inFlight('submitted'));
      tx.insert.mockReturnValueOnce(ledgerInsert).mockReturnValueOnce(auditInsert);
      const outcome = await applyLedgerCommand(ledgerCommand('attempt:att-1'));
      expect(outcome.result).toBe('applied');
      expect(ledgerInsert.values).toHaveBeenCalledWith(expect.objectContaining({ reference: 'attempt:att-1', amountCents: 10000 }));
    });

    it('does not let a pending (undeposited) attempt reference through, nor another attempt’s reference', async () => {
      const { applyLedgerCommand } = await import('@/lib/billing-store');
      loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
      setupLedger(inFlight('pending'));
      expect(await applyLedgerCommand(ledgerCommand('attempt:att-1'))).toMatchObject({ result: 'rejected', decision: { code: 'ATTEMPT_IN_FLIGHT' } });
      setupLedger(inFlight('submitted'));
      expect(await applyLedgerCommand(ledgerCommand('attempt:att-2'))).toMatchObject({ result: 'rejected', decision: { code: 'ATTEMPT_IN_FLIGHT' } });
    });

    it('still allows a refund', async () => {
      const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
      loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
      const { tx, ledgerInsert, auditInsert } = setupLedger({
        invoice: { status: 'paid', paidAt: new Date('2026-03-01T00:00:00.000Z'), paymentMethod: 'check' },
        entries: [{ kind: 'payment', amountCents: 10000, receivedAt: new Date('2026-03-01T00:00:00.000Z') }],
      });
      tx.insert.mockReturnValueOnce(ledgerInsert).mockReturnValueOnce(auditInsert);
      const response = await POST(postPayment({ ...payment, kind: 'refund', method: 'check', amountCents: 2500, notes: 'Goodwill' }), context);
      expect(response.status).toBe(200);
    });
  });

  it('rejects an unknown method before touching the database', async () => {
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');

    const response = await POST(postPayment({ ...payment, method: 'demand_draft' }), context);

    expect(response.status).toBe(400);
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('refuses cash, which the service agreement forbids', async () => {
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');

    const response = await POST(postPayment({ ...payment, method: 'cash' }), context);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'method must be one of zelle, check, bank_ach, card_external, other',
    });
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown invoice', async () => {
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
    dbMock.select.mockReturnValueOnce(queryChain([]));

    const response = await POST(postPayment(payment), context);

    expect(response.status).toBe(404);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });
});

describe('POST /api/workspace/billing/invoices/[id]/void', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 'staff@example.com', role: 'staff' });
    loadPayableFactsMock.mockResolvedValue(payableFacts('online'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function postVoid(reason: unknown) {
    return new NextRequest('http://localhost/api/workspace/billing/invoices/invoice-1/void', {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  it('voids an unpaid invoice and logs the reason', async () => {
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/void/route');
    const { tx, auditInsert, invoiceUpdate } = setupLedger();
    tx.insert.mockReturnValueOnce(auditInsert);

    const response = await POST(postVoid('Wrong amount'), context);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      entry_id: null,
      status: 'void',
      paid_cents: 0,
      refunded_cents: 0,
      net_paid_cents: 0,
      balance_cents: 10000,
    });
    expect(tx.insert).toHaveBeenCalledTimes(1);
    expect(invoiceUpdate.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'void', paidAt: null }));
    const audit = auditInsert.values.mock.calls[0][0] as { action: string; details: string };
    expect(audit.action).toBe('invoice_voided');
    expect(JSON.parse(audit.details).void_reason).toBe('Wrong amount');
  });

  it('releases the voided invoice deletion charges in the same transaction', async () => {
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/void/route');
    const { tx, auditInsert, invoiceUpdate } = setupLedger({
      voidSelects: [
        [], // no bank payment attempt in flight
        [{ id: 'line-1', kind: 'deletion', deletionChargeId: 'dc-1' }],
        [], // id-ordered charge pre-lock
        [{ id: 'dc-1', clientId: 'client-1', status: 'invoiced', invoiceLineItemId: 'line-1', creditLineItemId: null }],
      ],
    });
    const releaseAudit = queryChain(undefined);
    const chargeUpdate = queryChain([{ id: 'dc-1' }]);
    tx.insert.mockReturnValueOnce(auditInsert).mockReturnValueOnce(releaseAudit);
    tx.update.mockReturnValueOnce(invoiceUpdate).mockReturnValueOnce(chargeUpdate);

    const response = await POST(postVoid('Wrong amount'), context);

    expect(response.status).toBe(200);
    expect(invoiceUpdate.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'void' }));
    expect(chargeUpdate.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'verified', invoiceLineItemId: null }));
    const audit = releaseAudit.values.mock.calls[0][0] as { action: string; invoiceId: string };
    expect(audit).toMatchObject({ action: 'deletion_charge_released', invoiceId: 'invoice-1' });
  });

  it('refuses to void while money is still held', async () => {
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/void/route');
    const { tx } = setupLedger({ entries: [{ kind: 'payment', amountCents: 500, receivedAt: new Date('2026-03-01T00:00:00.000Z') }] });

    const response = await POST(postVoid('Wrong amount'), context);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Refund every payment before voiding this invoice',
      code: 'VOID_REQUIRES_ZERO_NET_PAID',
    });
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('refuses to void while a bank payment attempt is in flight', async () => {
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/void/route');
    const { tx } = setupLedger({ voidSelects: [[{ id: 'att-1', status: 'pending' }]] });

    const response = await POST(postVoid('Wrong amount'), context);

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('ATTEMPT_IN_FLIGHT');
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('requires a reason', async () => {
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/void/route');
    setupLedger();

    const response = await POST(postVoid(''), context);

    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('VOID_REASON_REQUIRED');
  });
});
