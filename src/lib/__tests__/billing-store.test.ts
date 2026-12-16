vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), transaction: vi.fn(), insert: vi.fn(), update: vi.fn() }));
const factsMock = vi.hoisted(() => ({ loadPayableFacts: vi.fn(), lockEngagementBillingFacts: vi.fn() }));
vi.mock('@/lib/billing-facts', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/billing-facts')>()), ...factsMock }));

vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  eq: (column: unknown, value: unknown) => ({ op: 'eq', column, value }),
  ne: (column: unknown, value: unknown) => ({ op: 'ne', column, value }),
  and: (...parts: unknown[]) => ({ op: 'and', parts }),
}));
vi.mock('@/db/client', () => ({ db: dbMock }));

import { applyLedgerCommand, createInvoice } from '@/lib/billing-store';

function eventChain(serviceType: string) {
  const events = queryChain([]);
  dbMock.select
    .mockReturnValueOnce(queryChain([{ id: 'engagement-1', serviceType }]))
    .mockReturnValueOnce(events)
    .mockReturnValueOnce(queryChain([]));
  return events;
}

function invoiceInput() {
  return {
    clientId: 'client-1',
    serviceEngagementId: 'engagement-1',
    servicesRenderedEventId: null,
    invoiceServiceType: null,
    amountCents: 100,
    description: null,
    dueDate: null,
    actorUserId: 'staff-1',
    ipAddress: null,
    now: new Date('2027-01-01T00:00:00.000Z'),
  };
}

async function queriedEventType(serviceType: string) {
  const events = eventChain(serviceType);
  const result = await createInvoice(invoiceInput());
  expect(result).toMatchObject({ result: 'rejected', code: 'SERVICES_RENDERED_EVENT_REQUIRED' });
  const clause = events.where.mock.calls[0][0] as { parts: Array<{ value: unknown }> };
  return clause.parts.map((part) => part.value);
}

describe('createInvoice qualifying event lookup', () => {
  beforeEach(() => vi.resetAllMocks());

  it('filters on the audit-delivered event for a credit audit engagement', async () => {
    const values = await queriedEventType('credit_audit');
    expect(values).toContain('credit_audit_delivered');
    expect(values).not.toContain('first_dispute_package_submitted');
  });

  it('refuses a restoration invoice before any event lookup: restoration bills only per verified deletion (ADR 0006)', async () => {
    const events = eventChain('credit_restoration');

    const result = await createInvoice(invoiceInput());

    expect(result).toMatchObject({ result: 'rejected', status: 409, code: 'ROUND_INVOICE_REQUIRED' });
    expect(events.where).not.toHaveBeenCalled();
  });
});

describe('applyLedgerCommand with moneyAlreadyReceived', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
    dbMock.insert.mockImplementation(() => queryChain(undefined));
    dbMock.update.mockImplementation(() => queryChain(undefined));
    // Closed by a client cancellation: not payable.
    factsMock.loadPayableFacts.mockResolvedValue({ clientId: 'client-1', gateRecords: [], facts: { engagementId: 'engagement-1', blockingGateChecks: [], hasServicesRenderedEvent: true, invoiceLines: null, serviceType: 'credit_audit', engagement: {}, now: new Date('2027-01-02T00:00:00.000Z') } });
    factsMock.lockEngagementBillingFacts.mockResolvedValue({ status: 'closed', closureReason: 'cancelled_by_client', salesChannel: null, servicePeriodEndsAt: null, resultsAchievedAt: null, resultsVerificationReportDate: null, resultsVerifiedAt: null });
  });

  const queueReads = (inFlight: unknown[]) => {
    const invoice = { id: 'inv-1', clientId: 'client-1', serviceEngagementId: 'engagement-1', amount: 25000, status: 'pending', paidAt: null, paymentMethod: null, refundedAt: null, refundReason: null };
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'inv-1', serviceEngagementId: 'engagement-1' }]))
      .mockReturnValueOnce(queryChain([invoice]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain(inFlight));
  };
  const command = (reference: string) => ({ type: 'record_payment' as const, method: 'bank_ach' as const, amountCents: 25000, receivedAt: new Date('2027-01-01T00:00:00.000Z'), reference, notes: null });
  const base = { invoiceId: 'inv-1', actorUserId: 'staff-1', ipAddress: null, now: new Date('2027-01-02T00:00:00.000Z') };

  it('rejects a payment on a non-payable invoice by default', async () => {
    queueReads([]);
    expect(await applyLedgerCommand({ ...base, command: command('attempt:att-1') })).toMatchObject({ result: 'rejected', decision: { code: 'INVOICE_NOT_PAYABLE' } });
  });

  it("records the receipt of an attempt's own money on a non-payable invoice when asked", async () => {
    queueReads([{ id: 'att-1', status: 'submitted' }]);
    expect(await applyLedgerCommand({ ...base, command: command('attempt:att-1'), moneyAlreadyReceived: true })).toMatchObject({ result: 'applied' });
  });

  it('never bypasses payability for a payment that is not an attempt receipt', async () => {
    queueReads([]);
    expect(await applyLedgerCommand({ ...base, command: command('cash drawer'), moneyAlreadyReceived: true })).toMatchObject({ result: 'rejected', decision: { code: 'INVOICE_NOT_PAYABLE' } });
  });
});
