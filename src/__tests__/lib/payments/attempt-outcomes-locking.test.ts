import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
const applyLedgerCommandMock = vi.hoisted(() => vi.fn());
const loadPayableFactsMock = vi.hoisted(() => vi.fn());
const lockEngagementMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/billing-store', () => ({ applyLedgerCommand: applyLedgerCommandMock }));
vi.mock('@/lib/billing-facts', () => ({ loadPayableFacts: loadPayableFactsMock, lockEngagementBillingFacts: lockEngagementMock }));
vi.mock('@/lib/payments/authorization-store', () => ({ revokeBankAuthorization: vi.fn() }));
vi.mock('@/lib/payments/config', () => ({ getPaymentsConfig: vi.fn() }));
vi.mock('@/lib/payments/notices', () => ({ notifyPaymentReturned: vi.fn(), notifyPaymentSettled: vi.fn() }));
vi.mock('@/lib/payments/invoice-balance', () => ({ loadOutstandingBalanceCents: vi.fn() }));

const now = new Date('2026-03-10T12:00:00.000Z');
const actor = { actorUserId: 'staff-1', ipAddress: null, now };

const attemptRow = (overrides: Record<string, unknown>) => ({
  id: 'attempt-1',
  invoiceId: 'invoice-1',
  serviceEngagementId: null,
  clientId: 'client-1',
  authorizationId: 'auth-1',
  method: 'ach',
  amountCents: 5000,
  status: 'pending',
  revealOpenedAt: null,
  invoiceNumber: 'INV-1',
  invoiceStatus: 'pending',
  invoiceAmount: 5000,
  authorizationStatus: 'active',
  ...overrides,
});

describe('payment attempt outcomes: locking and connections', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('mark deposited locks the invoice FOR NO KEY UPDATE so an authorization revocation cannot deadlock with it', async () => {
    const { markDeposited } = await import('@/lib/payments/attempt-outcomes');
    dbMock.select.mockReturnValueOnce(queryChain([attemptRow({ status: 'pending' })]));
    const invoiceLock = queryChain([{ id: 'invoice-1', amount: 5000, status: 'pending' }]);
    const tx = { select: vi.fn().mockReturnValueOnce(invoiceLock) };
    dbMock.transaction.mockImplementationOnce(async (work: (executor: typeof tx) => unknown) => work(tx));

    await markDeposited({ attemptId: 'attempt-1', clientId: 'client-1', ...actor });

    expect(invoiceLock.for).toHaveBeenCalledWith('no key update');
    expect(invoiceLock.for).not.toHaveBeenCalledWith('update');
  });

  it('settle prepares the payable facts before it checks out its transaction and hands them to the ledger with tx', async () => {
    const { markSettled } = await import('@/lib/payments/attempt-outcomes');
    const facts = { facts: { engagementId: 'engagement-1' } };
    dbMock.select
      .mockReturnValueOnce(queryChain([attemptRow({ status: 'submitted', serviceEngagementId: 'engagement-1' })]))
      .mockReturnValueOnce(queryChain([])); // no ledger entry yet
    loadPayableFactsMock.mockResolvedValue(facts);
    applyLedgerCommandMock.mockResolvedValue({ result: 'applied', entryId: 'entry-1' });
    const tx = {
      select: vi.fn(),
      insert: vi.fn(() => queryChain(undefined)),
      update: vi.fn(() => queryChain([{ id: 'attempt-1' }])),
    };
    dbMock.transaction.mockImplementationOnce(async (work: (executor: typeof tx) => unknown) => work(tx));

    const result = await markSettled({ attemptId: 'attempt-1', clientId: 'client-1', receivedAt: now, ...actor });

    expect(result).toEqual({ result: 'ok' });
    expect(loadPayableFactsMock.mock.invocationCallOrder[0]).toBeLessThan(dbMock.transaction.mock.invocationCallOrder[0]);
    expect(applyLedgerCommandMock).toHaveBeenCalledTimes(1);
    expect(applyLedgerCommandMock.mock.calls[0][0]).toMatchObject({ tx, payableFacts: facts });
  });
});
