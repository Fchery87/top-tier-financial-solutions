import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), transaction: vi.fn() }));
const storeMock = vi.hoisted(() => ({ applyLedgerCommand: vi.fn() }));
const authMock = vi.hoisted(() => ({ revokeBankAuthorization: vi.fn() }));
const noticeMock = vi.hoisted(() => ({ notifyPaymentSettled: vi.fn(), notifyPaymentReturned: vi.fn() }));
const configMock = vi.hoisted(() => ({ getPaymentsConfig: vi.fn() }));
const factsMock = vi.hoisted(() => ({ loadPayableFacts: vi.fn(), lockEngagementBillingFacts: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/billing-store', () => storeMock);
vi.mock('@/lib/payments/authorization-store', () => authMock);
vi.mock('@/lib/payments/notices', () => noticeMock);
vi.mock('@/lib/payments/config', () => configMock);
vi.mock('@/lib/billing-facts', () => factsMock);
const decisionMock = vi.hoisted(() => ({ payable: { payable: true } as unknown }));
vi.mock('@/lib/billing-readiness', () => ({ decideInvoicePayable: () => decisionMock.payable }));

import { cancelPending, markDeposited, markReturned, markSettled } from '@/lib/payments/attempt-outcomes';

const LOCKED_INVOICE = [{ id: 'inv-1', amount: 25000, status: 'pending' }];
const NOW = new Date('2027-03-20T12:00:00.000Z');
const actor = { actorUserId: 'u1', ipAddress: '1.2.3.4', now: NOW };
const attemptRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'att-1', invoiceId: 'inv-1', clientId: 'c1', authorizationId: 'auth-1', method: 'demand_draft',
  amountCents: 25000, status: 'submitted', revealOpenedAt: null, invoiceNumber: 'INV-2703-AAAA', invoiceStatus: 'pending',
  invoiceAmount: 25000, authorizationStatus: 'active', serviceEngagementId: 'eng-1', ...overrides,
});

// Select order: 1 = attempt (joined with its invoice and its authorization, so authorizationStatus comes in the
// same row), 2 = ledger rows: markDeposited's balance entries, markSettled's idempotency check, markReturned's guard,
// 3 = attempt re-read after a lost settle race.
function setup(opts: { attempt?: unknown; existingLedger?: unknown[]; updateRows?: unknown[]; reread?: unknown; lockedInvoice?: unknown[]; taskRows?: unknown[]; auditRows?: unknown[]; afterLedger?: unknown[][] }) {
  const sets: Array<Record<string, unknown>> = [];
  const inserts: Array<Record<string, unknown>> = [];
  dbMock.select.mockReset(); // drop any queued rows a previous setup() in the same test left unread
  dbMock.select
    .mockReturnValueOnce(queryChain(opts.attempt === undefined ? [attemptRow()] : [opts.attempt].filter(Boolean)));
  // markDeposited only: the invoice row locked inside its transaction sits before the balance's ledger rows.
  if (opts.lockedInvoice) dbMock.select.mockReturnValueOnce(queryChain(opts.lockedInvoice));
  dbMock.select
    .mockReturnValueOnce(queryChain(opts.existingLedger ?? []));
  // A retry whose ledger entry exists derives the refund from the refund task, then from the settled audit row.
  if (opts.existingLedger && opts.existingLedger.length > 0) {
    dbMock.select.mockReturnValueOnce(queryChain(opts.taskRows ?? [])).mockReturnValueOnce(queryChain(opts.auditRows ?? []));
  }
  dbMock.select.mockReturnValueOnce(queryChain(opts.reread === undefined ? [] : [opts.reread]));
  dbMock.update.mockImplementation(() => {
    const chain = queryChain(opts.updateRows ?? [{ id: 'att-1' }]);
    chain.set.mockImplementation((values: Record<string, unknown>) => { sets.push(values); return chain; });
    return chain;
  });
  dbMock.insert.mockImplementation(() => {
    const chain = queryChain(undefined);
    chain.values.mockImplementation((values: Record<string, unknown>) => { inserts.push(values); return chain; });
    return chain;
  });
  return { sets, inserts };
}

describe('attempt outcomes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: 'Top Tier' });
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    factsMock.loadPayableFacts.mockResolvedValue({ clientId: 'c1', gateRecords: [], facts: { engagementId: 'eng-1' } });
    factsMock.lockEngagementBillingFacts.mockResolvedValue({ status: 'active' });
    decisionMock.payable = { payable: true };
  });

  it('marks a pending draft deposited', async () => {
    const { sets, inserts } = setup({ attempt: attemptRow({ status: 'pending' }), lockedInvoice: LOCKED_INVOICE });
    expect(await markDeposited({ attemptId: 'att-1', clientId: 'c1', ...actor })).toEqual({ result: 'ok' });
    expect(sets[0]).toMatchObject({ status: 'submitted', submittedAt: NOW });
    expect(inserts.some((row) => row.action === 'payment_attempt_submitted')).toBe(true);
  });

  it('refuses to deposit an attempt that is not pending', async () => {
    setup({ attempt: attemptRow({ status: 'settled' }) });
    expect(await markDeposited({ attemptId: 'att-1', clientId: 'c1', ...actor })).toMatchObject({ result: 'rejected', code: 'WRONG_STATE' });
  });

  it('refuses to deposit when the invoice is no longer open for collection', async () => {
    const { sets } = setup({ attempt: attemptRow({ status: 'pending', invoiceStatus: 'void' }) });
    expect(await markDeposited({ attemptId: 'att-1', clientId: 'c1', ...actor })).toEqual({
      result: 'rejected',
      code: 'WRONG_STATE',
      reason: 'The invoice is no longer open for collection',
    });
    expect(sets).toHaveLength(0);
  });

  it('refuses to deposit when the authorization is no longer active', async () => {
    for (const authorizationStatus of ['revoked', 'superseded']) {
      const { sets, inserts } = setup({ attempt: attemptRow({ status: 'pending', authorizationStatus }) });
      expect(await markDeposited({ attemptId: 'att-1', clientId: 'c1', ...actor })).toEqual({
        result: 'rejected',
        code: 'WRONG_STATE',
        reason: 'The bank authorization for this attempt is no longer active',
      });
      expect(sets).toHaveLength(0);
      expect(inserts).toHaveLength(0);
    }
  });

  it('locks the invoice FOR NO KEY UPDATE (no deadlock with a revocation), then the engagement, and only then moves the attempt (lock order)', async () => {
    const { sets } = setup({ attempt: attemptRow({ status: 'pending' }), lockedInvoice: LOCKED_INVOICE });
    expect(await markDeposited({ attemptId: 'att-1', clientId: 'c1', ...actor })).toEqual({ result: 'ok' });
    const invoiceLock = (dbMock.select.mock.results[1].value as { for: ReturnType<typeof vi.fn> }).for;
    expect(invoiceLock).toHaveBeenCalledWith('no key update');
    expect(factsMock.lockEngagementBillingFacts).toHaveBeenCalledWith(dbMock, 'eng-1');
    expect(invoiceLock.mock.invocationCallOrder[0]).toBeLessThan(factsMock.lockEngagementBillingFacts.mock.invocationCallOrder[0]);
    expect(factsMock.lockEngagementBillingFacts.mock.invocationCallOrder[0]).toBeLessThan(dbMock.update.mock.invocationCallOrder[0]);
    expect(sets[0]).toMatchObject({ status: 'submitted' });
  });

  it('refuses INVOICE_NOT_PAYABLE (409) after a CROA cancellation and leaves the attempt pending', async () => {
    const { sets, inserts } = setup({ attempt: attemptRow({ status: 'pending' }), lockedInvoice: LOCKED_INVOICE });
    decisionMock.payable = { payable: false, blockers: [{ kind: 'engagement_closed' }] };
    expect(await markDeposited({ attemptId: 'att-1', clientId: 'c1', ...actor })).toMatchObject({ result: 'rejected', code: 'INVOICE_NOT_PAYABLE' });
    expect(sets).toHaveLength(0);
    expect(inserts).toHaveLength(0);
  });

  it('refuses INVOICE_NOT_PAYABLE when the engagement row no longer exists', async () => {
    const { sets } = setup({ attempt: attemptRow({ status: 'pending' }), lockedInvoice: LOCKED_INVOICE });
    factsMock.lockEngagementBillingFacts.mockResolvedValue(null);
    expect(await markDeposited({ attemptId: 'att-1', clientId: 'c1', ...actor })).toMatchObject({ code: 'INVOICE_NOT_PAYABLE' });
    expect(sets).toHaveLength(0);
  });

  it('refuses when the locked invoice is no longer pending', async () => {
    const { sets } = setup({ attempt: attemptRow({ status: 'pending' }), lockedInvoice: [{ id: 'inv-1', amount: 25000, status: 'void' }] });
    expect(await markDeposited({ attemptId: 'att-1', clientId: 'c1', ...actor })).toMatchObject({ code: 'WRONG_STATE' });
    expect(sets).toHaveLength(0);
  });

  it('refuses BALANCE_CHANGED when a manual payment was recorded after the attempt was created', async () => {
    const { sets, inserts } = setup({
      attempt: attemptRow({ status: 'pending' }),
      lockedInvoice: LOCKED_INVOICE,
      existingLedger: [{ kind: 'payment', amountCents: 5000, receivedAt: NOW }],
    });
    expect(await markDeposited({ attemptId: 'att-1', clientId: 'c1', ...actor })).toEqual({
      result: 'rejected',
      code: 'BALANCE_CHANGED',
      reason: 'The invoice balance changed since this attempt was created. Cancel the attempt and collect again',
    });
    expect(sets).toHaveLength(0);
    expect(inserts).toHaveLength(0);
  });

  it('settles through the ledger, then marks the attempt settled and tells the client', async () => {
    const { sets } = setup({});
    storeMock.applyLedgerCommand.mockResolvedValue({ result: 'applied', summary: {}, entryId: 'led-1' });
    const out = await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor });
    expect(out).toEqual({ result: 'ok' });
    expect(storeMock.applyLedgerCommand).toHaveBeenCalledWith(expect.objectContaining({
      invoiceId: 'inv-1',
      command: expect.objectContaining({ type: 'record_payment', method: 'check', amountCents: 25000, reference: 'attempt:att-1' }),
    }));
    expect(sets[0]).toMatchObject({ status: 'settled', ledgerEntryId: 'led-1' });
    expect(noticeMock.notifyPaymentSettled).toHaveBeenCalled();
  });

  it('records money genuinely received on an invoice that became unpayable, and creates an urgent refund task', async () => {
    const { sets, inserts } = setup({});
    storeMock.applyLedgerCommand
      .mockResolvedValueOnce({ result: 'rejected', decision: { ok: false, code: 'INVOICE_NOT_PAYABLE', reason: 'not payable' } })
      .mockResolvedValueOnce({ result: 'applied', summary: {}, entryId: 'led-2' });
    expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toEqual({ result: 'ok' });
    expect(storeMock.applyLedgerCommand).toHaveBeenCalledTimes(2);
    expect(storeMock.applyLedgerCommand.mock.calls[0][0].moneyAlreadyReceived).toBeUndefined();
    expect(storeMock.applyLedgerCommand.mock.calls[1][0]).toMatchObject({ moneyAlreadyReceived: true, command: { reference: 'attempt:att-1', amountCents: 25000 } });
    expect(sets[0]).toMatchObject({ status: 'settled', ledgerEntryId: 'led-2' });
    const task = inserts.find((row) => row.title === 'Refund a payment received on a non-payable invoice')!;
    expect(task).toMatchObject({ priority: 'urgent', visibleToClient: false, clientId: 'c1', status: 'todo' });
    // No client name, email or bank detail: only the invoice number and the amount.
    expect(task.description).toContain('INV-2703-AAAA');
    expect(task.description).not.toMatch(/@|account number|routing/i);
    expect(noticeMock.notifyPaymentSettled).not.toHaveBeenCalled();
  });

  it('does not create a refund task for other ledger rejections or a normal settle', async () => {
    const { inserts } = setup({});
    storeMock.applyLedgerCommand.mockResolvedValue({ result: 'rejected', decision: { ok: false, code: 'AMOUNT_EXCEEDS_BALANCE', reason: 'x' } });
    expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toMatchObject({ code: 'LEDGER_REJECTED' });
    expect(storeMock.applyLedgerCommand).toHaveBeenCalledTimes(1);
    expect(inserts.some((row) => row.priority === 'urgent')).toBe(false);
  });

  it('uses the bank_ach ledger method for ACH', async () => {
    setup({ attempt: attemptRow({ method: 'ach' }) });
    storeMock.applyLedgerCommand.mockResolvedValue({ result: 'applied', summary: {}, entryId: 'led-1' });
    await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor });
    expect(storeMock.applyLedgerCommand.mock.calls[0][0].command.method).toBe('bank_ach');
  });

  it('leaves the attempt submitted when the ledger rejects the payment', async () => {
    const { sets } = setup({});
    storeMock.applyLedgerCommand.mockResolvedValue({ result: 'rejected', decision: { ok: false, code: 'INVOICE_NOT_PAYABLE', reason: 'blocked' } });
    expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toMatchObject({ result: 'rejected', code: 'LEDGER_REJECTED' });
    expect(sets).toHaveLength(0);
  });

  it('finishes a settle whose ledger entry already exists without paying twice', async () => {
    const { sets } = setup({ existingLedger: [{ id: 'led-9' }] });
    expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toEqual({ result: 'ok' });
    expect(storeMock.applyLedgerCommand).not.toHaveBeenCalled();
    expect(sets[0]).toMatchObject({ status: 'settled', ledgerEntryId: 'led-9' });
  });

  describe('markSettled is one transaction (N2)', () => {
    // Reads go through db; every write must go through the transaction object, never the bare db.
    function txSetup(opts: { existingLedger?: unknown[]; taskFails?: boolean; updateRows?: unknown[]; txSelects?: unknown[][] } = {}) {
      const writes: Array<{ kind: string; values: Record<string, unknown> }> = [];
      const committed: string[] = [];
      const txMock = {
        update: vi.fn(() => {
          const chain = queryChain(opts.updateRows ?? [{ id: 'att-1' }]);
          chain.set.mockImplementation((values: Record<string, unknown>) => { writes.push({ kind: 'update', values }); return chain; });
          return chain;
        }),
        insert: vi.fn(() => {
          const chain = queryChain(undefined);
          chain.values.mockImplementation((values: Record<string, unknown>) => {
            if (opts.taskFails && values.title === 'Refund a payment received on a non-payable invoice') throw new Error('crash before the refund task');
            writes.push({ kind: 'insert', values });
            return chain;
          });
          return chain;
        }),
        // In-transaction reads, in order: refund-task / audit lookups on a retry, or the attempt status after a ledger rejection.
        select: vi.fn(),
      };
      for (const rows of opts.txSelects ?? []) txMock.select.mockReturnValueOnce(queryChain(rows));
      txMock.select.mockImplementation(() => queryChain([]));
      dbMock.select.mockReset();
      dbMock.select
        .mockReturnValueOnce(queryChain([attemptRow()]))
        .mockReturnValueOnce(queryChain(opts.existingLedger ?? []))
        .mockReturnValueOnce(queryChain([]));
      dbMock.transaction.mockImplementation(async (callback: (tx: typeof txMock) => unknown) => {
        const result = await callback(txMock);
        committed.push('commit');
        return result;
      });
      return { txMock, writes, committed };
    }
    const unpayable = () => storeMock.applyLedgerCommand
      .mockResolvedValueOnce({ result: 'rejected', decision: { ok: false, code: 'INVOICE_NOT_PAYABLE', reason: 'not payable' } })
      .mockResolvedValueOnce({ result: 'applied', summary: {}, entryId: 'led-2' });

    it('runs the ledger write in the same transaction as the attempt transition, audit row and refund task', async () => {
      const { txMock, writes } = txSetup();
      unpayable();
      expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toEqual({ result: 'ok' });
      expect(dbMock.transaction).toHaveBeenCalledTimes(1);
      for (const call of storeMock.applyLedgerCommand.mock.calls) expect(call[0].tx).toBe(txMock);
      expect(storeMock.applyLedgerCommand.mock.calls[1][0].command.notes).toMatch(/Refund required/);
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(dbMock.insert).not.toHaveBeenCalled();
      expect(writes.map((write) => write.values.title ?? write.values.action ?? write.values.status)).toEqual([
        'settled', 'payment_attempt_settled', 'Refund a payment received on a non-payable invoice',
      ]);
      expect(writes[2].values.id).toBe('refund-task:att-1');
    });

    it('a crash before the refund task rolls everything back: no notice, error surfaces, nothing committed', async () => {
      const { committed } = txSetup({ taskFails: true });
      unpayable();
      await expect(markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).rejects.toThrow('crash before the refund task');
      expect(committed).toEqual([]);
      expect(noticeMock.notifyPaymentSettled).not.toHaveBeenCalled();
    });

    it('sends the client notice only after the commit, and never for a refund-required receipt', async () => {
      const { committed } = txSetup();
      noticeMock.notifyPaymentSettled.mockImplementation(() => { expect(committed).toEqual(['commit']); });
      storeMock.applyLedgerCommand.mockResolvedValue({ result: 'applied', summary: {}, entryId: 'led-1' });
      await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor });
      expect(noticeMock.notifyPaymentSettled).toHaveBeenCalledTimes(1);

      vi.mocked(noticeMock.notifyPaymentSettled).mockClear();
      txSetup();
      unpayable();
      await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor });
      expect(noticeMock.notifyPaymentSettled).not.toHaveBeenCalled();
    });

    it('a retry whose ledger entry exists derives the refund from the existing refund task: creates the task idempotently and sends no notice', async () => {
      const { writes } = txSetup({ existingLedger: [{ id: 'led-2', notes: null }], txSelects: [[{ id: 'refund-task:att-1' }]] });
      expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toEqual({ result: 'ok' });
      expect(storeMock.applyLedgerCommand).not.toHaveBeenCalled();
      const task = writes.find((write) => write.values.title === 'Refund a payment received on a non-payable invoice');
      expect(task?.values.id).toBe('refund-task:att-1'); // deterministic id + onConflictDoNothing: a second retry adds no duplicate
      expect(noticeMock.notifyPaymentSettled).not.toHaveBeenCalled();
    });

    it('a retry derives the refund from the audit row refund_required flag when no task row is found', async () => {
      const { writes } = txSetup({
        existingLedger: [{ id: 'led-2', notes: null }],
        txSelects: [[], [{ details: JSON.stringify({ attempt_id: 'att-other', refund_required: true }) }, { details: JSON.stringify({ attempt_id: 'att-1', ledger_entry_id: 'led-2', refund_required: true }) }]],
      });
      expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toEqual({ result: 'ok' });
      expect(writes.some((write) => write.values.id === 'refund-task:att-1')).toBe(true);
      expect(noticeMock.notifyPaymentSettled).not.toHaveBeenCalled();
    });

    it('ignores the ledger note text: a note alone, with no refund task or audit flag, does not make a retry refund-required', async () => {
      const { writes } = txSetup({
        existingLedger: [{ id: 'led-2', notes: 'Received after the invoice stopped being payable. Refund required.' }],
        txSelects: [[], [{ details: JSON.stringify({ attempt_id: 'att-1', ledger_entry_id: 'led-2' }) }]],
      });
      expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toEqual({ result: 'ok' });
      expect(writes.some((write) => write.values.title)).toBe(false);
      expect(noticeMock.notifyPaymentSettled).toHaveBeenCalledTimes(1);
    });

    it('uses ON CONFLICT DO NOTHING for the refund task', async () => {
      txSetup();
      const { txMock } = txSetup();
      unpayable();
      await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor });
      const taskInsert = txMock.insert.mock.results.map((r) => r.value).find((chain) => chain.values.mock.calls[0]?.[0]?.id === 'refund-task:att-1');
      expect(taskInsert.onConflictDoNothing).toHaveBeenCalled();
    });

    it('a retry of a normal (payable) entry creates no task and notifies once', async () => {
      const { writes } = txSetup({ existingLedger: [{ id: 'led-1', notes: null }], txSelects: [[], []] });
      expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toEqual({ result: 'ok' });
      expect(writes.some((write) => write.values.title)).toBe(false);
      expect(noticeMock.notifyPaymentSettled).toHaveBeenCalledTimes(1);
    });

    it('double-click: when the ledger rejects because the first click already settled it, re-reads the attempt in the transaction and returns ok without a second audit or notice', async () => {
      const { writes } = txSetup({ txSelects: [[{ status: 'settled' }]] });
      storeMock.applyLedgerCommand.mockResolvedValue({ result: 'rejected', decision: { ok: false, code: 'AMOUNT_EXCEEDS_BALANCE', reason: 'already paid' } });
      expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toEqual({ result: 'ok' });
      expect(writes).toHaveLength(0);
      expect(noticeMock.notifyPaymentSettled).not.toHaveBeenCalled();
    });

    it('a ledger rejection for an attempt that is still submitted stays LEDGER_REJECTED', async () => {
      txSetup({ txSelects: [[{ status: 'submitted' }]] });
      storeMock.applyLedgerCommand.mockResolvedValue({ result: 'rejected', decision: { ok: false, code: 'AMOUNT_EXCEEDS_BALANCE', reason: 'too much' } });
      expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toMatchObject({ result: 'rejected', code: 'LEDGER_REJECTED' });
    });

    it('rolls the ledger write back when the attempt was moved by another click', async () => {
      const { committed } = txSetup({ updateRows: [] });
      dbMock.select.mockReset();
      dbMock.select
        .mockReturnValueOnce(queryChain([attemptRow()]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([attemptRow({ status: 'returned' })]));
      storeMock.applyLedgerCommand.mockResolvedValue({ result: 'applied', summary: {}, entryId: 'led-1' });
      expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toMatchObject({ code: 'WRONG_STATE' });
      expect(committed).toEqual([]);
      expect(noticeMock.notifyPaymentSettled).not.toHaveBeenCalled();
    });
  });

  it('refuses a return once the ledger holds the payment, without transition or notice', async () => {
    const { sets, inserts } = setup({ existingLedger: [{ id: 'led-9' }] });
    expect(await markReturned({ attemptId: 'att-1', clientId: 'c1', returnCode: 'DRAFT_NSF', ...actor })).toMatchObject({ result: 'rejected', code: 'WRONG_STATE' });
    expect(sets).toHaveLength(0);
    expect(inserts).toHaveLength(0);
    expect(noticeMock.notifyPaymentReturned).not.toHaveBeenCalled();
  });

  it('reports WRONG_STATE when a settle loses the race and the attempt is not settled', async () => {
    const { inserts } = setup({ updateRows: [], reread: attemptRow({ status: 'returned' }) });
    storeMock.applyLedgerCommand.mockResolvedValue({ result: 'applied', summary: {}, entryId: 'led-1' });
    expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toMatchObject({ result: 'rejected', code: 'WRONG_STATE' });
    expect(inserts).toHaveLength(0);
    expect(noticeMock.notifyPaymentSettled).not.toHaveBeenCalled();
  });

  it('treats a lost settle race as ok when the attempt is already settled, with no second audit or notice', async () => {
    const { inserts } = setup({ updateRows: [], reread: attemptRow({ status: 'settled' }) });
    storeMock.applyLedgerCommand.mockResolvedValue({ result: 'applied', summary: {}, entryId: 'led-1' });
    expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toEqual({ result: 'ok' });
    expect(inserts).toHaveLength(0);
    expect(noticeMock.notifyPaymentSettled).not.toHaveBeenCalled();
  });

  it('writes no audit row when a deposit or cancel loses its update', async () => {
    const first = setup({ attempt: attemptRow({ status: 'pending' }), lockedInvoice: LOCKED_INVOICE, updateRows: [] });
    expect(await markDeposited({ attemptId: 'att-1', clientId: 'c1', ...actor })).toMatchObject({ code: 'WRONG_STATE' });
    expect(first.inserts).toHaveLength(0);
    const second = setup({ attempt: attemptRow({ status: 'pending' }), updateRows: [] });
    expect(await cancelPending({ attemptId: 'att-1', clientId: 'c1', reason: 'x', ...actor })).toMatchObject({ code: 'WRONG_STATE' });
    expect(second.inserts).toHaveLength(0);
  });

  it('passes receivedAt to the ledger unchanged', async () => {
    setup({});
    storeMock.applyLedgerCommand.mockResolvedValue({ result: 'applied', summary: {}, entryId: 'led-1' });
    const receivedAt = new Date('2027-03-18T09:00:00.000Z');
    await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt, ...actor });
    expect(storeMock.applyLedgerCommand.mock.calls[0][0].command.receivedAt).toBe(receivedAt);
  });

  it('never echoes an unknown return code to the client but audits the raw code', async () => {
    const { sets, inserts } = setup({});
    await markReturned({ attemptId: 'att-1', clientId: 'c1', returnCode: 'ZZZ', ...actor });
    expect(noticeMock.notifyPaymentReturned.mock.calls[0][4]).toBe('Returned by your bank');
    expect(sets[0]).toMatchObject({ returnCode: 'ZZZ' });
    expect(inserts.find((row) => row.action === 'payment_attempt_returned')?.details).toContain('ZZZ');
  });

  it('records a retryable return with a retry date and keeps the authorization', async () => {
    const { sets } = setup({});
    expect(await markReturned({ attemptId: 'att-1', clientId: 'c1', returnCode: 'DRAFT_NSF', ...actor })).toEqual({ result: 'ok' });
    expect(sets[0]).toMatchObject({ status: 'returned', returnCode: 'DRAFT_NSF' });
    expect(authMock.revokeBankAuthorization).not.toHaveBeenCalled();
    expect(noticeMock.notifyPaymentReturned).toHaveBeenCalledWith('c1', 'inv-1', 'INV-2703-AAAA', 25000, 'Insufficient funds', '2027-03-30');
  });

  it('revokes the authorization after an unauthorized return and sends no retry date', async () => {
    setup({});
    await markReturned({ attemptId: 'att-1', clientId: 'c1', returnCode: 'R10', ...actor });
    expect(authMock.revokeBankAuthorization).toHaveBeenCalledWith(expect.objectContaining({ authorizationId: 'auth-1', clientId: 'c1', by: 'system' }));
    expect(noticeMock.notifyPaymentReturned.mock.calls[0][5]).toBeNull();
  });

  it('treats an unknown return code as never retry', async () => {
    setup({});
    await markReturned({ attemptId: 'att-1', clientId: 'c1', returnCode: 'ZZZ', ...actor });
    expect(authMock.revokeBankAuthorization).toHaveBeenCalled();
  });

  it('requires a return code', async () => {
    setup({});
    expect(await markReturned({ attemptId: 'att-1', clientId: 'c1', returnCode: ' ', ...actor })).toMatchObject({ code: 'RETURN_CODE_REQUIRED' });
  });

  it('still records a return on a voided invoice so staff can log what happened at the bank', async () => {
    const { sets } = setup({ attempt: attemptRow({ invoiceStatus: 'void' }) });
    expect(await markReturned({ attemptId: 'att-1', clientId: 'c1', returnCode: 'DRAFT_NSF', ...actor })).toEqual({ result: 'ok' });
    expect(sets[0]).toMatchObject({ status: 'returned' });
  });

  it('cancels only a pending attempt', async () => {
    const { sets } = setup({ attempt: attemptRow({ status: 'pending' }) });
    expect(await cancelPending({ attemptId: 'att-1', clientId: 'c1', reason: 'Not deposited', ...actor })).toEqual({ result: 'ok' });
    expect(sets[0]).toMatchObject({ status: 'failed', failedReason: 'Not deposited' });
    setup({ attempt: attemptRow({ status: 'submitted' }) });
    expect(await cancelPending({ attemptId: 'att-1', clientId: 'c1', reason: 'x', ...actor })).toMatchObject({ code: 'WRONG_STATE' });
  });

  it('refuses to cancel after a print file was opened unless the paper draft is confirmed destroyed', async () => {
    const printedAt = new Date('2027-03-19T12:00:00.000Z');
    const refused = setup({ attempt: attemptRow({ status: 'pending', revealOpenedAt: printedAt }) });
    expect(await cancelPending({ attemptId: 'att-1', clientId: 'c1', reason: 'Not deposited', ...actor })).toEqual({
      result: 'rejected',
      code: 'WRONG_STATE',
      reason: 'A print file was opened for this attempt. Confirm the printed draft was destroyed before cancelling',
    });
    expect(refused.sets).toHaveLength(0);
    setup({ attempt: attemptRow({ status: 'pending', revealOpenedAt: printedAt }) });
    expect(await cancelPending({ attemptId: 'att-1', clientId: 'c1', reason: 'x', paperDestroyed: false, ...actor })).toMatchObject({ code: 'WRONG_STATE' });

    const { sets, inserts } = setup({ attempt: attemptRow({ status: 'pending', revealOpenedAt: printedAt }) });
    expect(await cancelPending({ attemptId: 'att-1', clientId: 'c1', reason: 'Not deposited', paperDestroyed: true, ...actor })).toEqual({ result: 'ok' });
    expect(sets[0]).toMatchObject({ status: 'failed' });
    const audit = inserts.find((row) => row.action === 'payment_attempt_cancelled')!;
    expect(JSON.parse(audit.details as string)).toEqual({ attempt_id: 'att-1', reason: 'Not deposited', print_file_opened: true, paper_destroyed: true });
  });

  it('still cancels a pending attempt on a voided invoice', async () => {
    const { sets } = setup({ attempt: attemptRow({ status: 'pending', invoiceStatus: 'void' }) });
    expect(await cancelPending({ attemptId: 'att-1', clientId: 'c1', reason: 'Invoice voided', ...actor })).toEqual({ result: 'ok' });
    expect(sets[0]).toMatchObject({ status: 'failed' });
  });

  it('returns NOT_FOUND for another client\'s attempt', async () => {
    setup({ attempt: null });
    expect(await markDeposited({ attemptId: 'att-1', clientId: 'someone-else', ...actor })).toMatchObject({ code: 'NOT_FOUND' });
  });
});
