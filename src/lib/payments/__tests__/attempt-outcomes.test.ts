import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), transaction: vi.fn() }));
const storeMock = vi.hoisted(() => ({ applyLedgerCommand: vi.fn() }));
const authMock = vi.hoisted(() => ({ revokeBankAuthorization: vi.fn() }));
const noticeMock = vi.hoisted(() => ({ notifyPaymentSettled: vi.fn(), notifyPaymentReturned: vi.fn() }));
const configMock = vi.hoisted(() => ({ getPaymentsConfig: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/billing-store', () => storeMock);
vi.mock('@/lib/payments/authorization-store', () => authMock);
vi.mock('@/lib/payments/notices', () => noticeMock);
vi.mock('@/lib/payments/config', () => configMock);

import { cancelPending, markDeposited, markReturned, markSettled } from '@/lib/payments/attempt-outcomes';

const NOW = new Date('2027-03-20T12:00:00.000Z');
const actor = { actorUserId: 'u1', ipAddress: '1.2.3.4', now: NOW };
const attemptRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'att-1', invoiceId: 'inv-1', clientId: 'c1', authorizationId: 'auth-1', method: 'demand_draft',
  amountCents: 25000, status: 'submitted', invoiceNumber: 'INV-2703-AAAA', invoiceStatus: 'pending', ...overrides,
});

function setup(opts: { attempt?: unknown; existingLedger?: unknown[]; updateRows?: unknown[] }) {
  const sets: Array<Record<string, unknown>> = [];
  const inserts: Array<Record<string, unknown>> = [];
  dbMock.select.mockReset(); // drop any queued rows a previous setup() in the same test left unread
  dbMock.select
    .mockReturnValueOnce(queryChain(opts.attempt === undefined ? [attemptRow()] : [opts.attempt].filter(Boolean)))
    .mockReturnValueOnce(queryChain(opts.existingLedger ?? []));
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
  });

  it('marks a pending draft deposited', async () => {
    const { sets, inserts } = setup({ attempt: attemptRow({ status: 'pending' }) });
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
