vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), transaction: vi.fn() }));
const factsMock = vi.hoisted(() => ({ loadPayableFacts: vi.fn(), lockEngagementBillingFacts: vi.fn() }));
const readinessMock = vi.hoisted(() => ({ decideInvoicePayable: vi.fn() }));
const configMock = vi.hoisted(() => ({ getPaymentsConfig: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/billing-facts', () => factsMock);
vi.mock('@/lib/billing-readiness', () => readinessMock);
vi.mock('@/lib/payments/config', () => configMock);
vi.mock('@/lib/payments/ach-processor', () => ({ achProcessor: { configured: false } }));

import { collectInvoice, previewCollection } from '@/lib/payments/collect-invoice';

const NOW = new Date('2027-03-20T12:00:00.000Z');
const invoice = {
  id: 'inv-1', clientId: 'c1', serviceEngagementId: 'e1', status: 'pending', amount: 25000,
  issuedAt: new Date('2027-03-01T12:00:00.000Z'), invoiceNumber: 'INV-2703-AAAA',
};
const input = { invoiceId: 'inv-1', clientId: 'c1', method: 'demand_draft' as const, expectedAmountCents: 25000, actorUserId: 'u1', ipAddress: '1.2.3.4', now: NOW };
/** The invoice_notice_sent audit row written when the advance notice went out (10-day hold from 2027-03-01). */
const noticeRow = (date = '2027-03-11', holdDays = 10) => ({ details: JSON.stringify({ earliest_collection_date: date, hold_days: holdDays }) });

/** Selects answer in order: invoice (lock), entries, attempts, authorization, latest notice row. */
function txWith(opts: { invoiceRow?: unknown; entries?: unknown[]; attempts?: unknown[]; authorization?: unknown[]; notice?: unknown[]; insertError?: unknown }) {
  const inserts: Array<Record<string, unknown>> = [];
  const select = vi.fn();
  select
    .mockReturnValueOnce(queryChain(opts.invoiceRow === undefined ? [invoice] : [opts.invoiceRow].filter(Boolean)))
    .mockReturnValueOnce(queryChain(opts.entries ?? []))
    .mockReturnValueOnce(queryChain(opts.attempts ?? []))
    .mockReturnValueOnce(queryChain(opts.authorization ?? [{ id: 'auth-1', engagementId: 'e1', status: 'active' }]))
    .mockReturnValueOnce(queryChain(opts.notice ?? [noticeRow()]));
  const tx = {
    select,
    insert: vi.fn(() => {
      const chain = queryChain(undefined);
      chain.values.mockImplementation((values: Record<string, unknown>) => {
        inserts.push(values);
        if (opts.insertError && 'method' in values) throw opts.insertError;
        return chain;
      });
      return chain;
    }),
  };
  dbMock.transaction.mockImplementation(async (work: (t: typeof tx) => unknown) => work(tx));
  return { inserts };
}

describe('collectInvoice', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: 'Top Tier' });
    dbMock.select.mockReturnValue(queryChain([invoice]));
    factsMock.loadPayableFacts.mockResolvedValue({ facts: { engagement: { salesChannel: 'online' } } });
    factsMock.lockEngagementBillingFacts.mockResolvedValue({ salesChannel: 'online' });
    readinessMock.decideInvoicePayable.mockReturnValue({ payable: true });
  });

  it('returns NOT_FOUND for an invoice that is not this client\'s', async () => {
    dbMock.select.mockReturnValue(queryChain([]));
    expect(await collectInvoice(input)).toMatchObject({ result: 'refused', code: 'NOT_FOUND' });
  });

  it('creates a pending attempt for the exact balance and audits it without bank numbers', async () => {
    const { inserts } = txWith({});
    const out = await collectInvoice(input);
    expect(out).toMatchObject({ result: 'created', method: 'demand_draft', amountCents: 25000, status: 'pending' });
    const attempt = inserts.find((row) => 'method' in row)!;
    expect(attempt).toMatchObject({ invoiceId: 'inv-1', clientId: 'c1', authorizationId: 'auth-1', status: 'pending', attemptNumber: 1, initiatedById: 'u1' });
    expect(inserts.some((row) => row.action === 'payment_attempt_created')).toBe(true);
  });

  it('refuses and writes an audit row when a guard fails', async () => {
    readinessMock.decideInvoicePayable.mockReturnValue({ payable: false, blockers: [{ kind: 'no_services_rendered' }] });
    const { inserts } = txWith({});
    const out = await collectInvoice(input);
    expect(out).toMatchObject({ result: 'refused', code: 'INVOICE_NOT_PAYABLE' });
    expect(inserts.find((row) => 'method' in row)).toBeUndefined();
    expect(inserts.find((row) => row.action === 'payment_collection_refused')).toBeDefined();
  });

  it('re-decides under the shared engagement lock, so a cancellation committed after the first read refuses the collection', async () => {
    factsMock.lockEngagementBillingFacts.mockResolvedValue({ salesChannel: 'online', status: 'closed', closureReason: 'cancelled_by_client' });
    readinessMock.decideInvoicePayable.mockImplementation((facts: { engagement: { closureReason?: string } }) => (
      facts.engagement.closureReason === 'cancelled_by_client'
        ? { payable: false, blockers: [{ kind: 'engagement_cancelled_by_client' }] }
        : { payable: true }));
    const { inserts } = txWith({});

    expect(await collectInvoice(input)).toMatchObject({ result: 'refused', code: 'INVOICE_NOT_PAYABLE' });
    expect(factsMock.lockEngagementBillingFacts).toHaveBeenCalledWith(expect.anything(), 'e1');
    expect(inserts.find((row) => 'method' in row)).toBeUndefined();
    expect(inserts.find((row) => row.action === 'payment_collection_refused')).toBeDefined();
  });

  it('refuses ACH while no processor is connected', async () => {
    txWith({});
    expect(await collectInvoice({ ...input, method: 'ach' })).toMatchObject({ result: 'refused', code: 'ACH_NOT_AVAILABLE' });
  });

  it('turns a double-click unique violation into ATTEMPT_IN_FLIGHT', async () => {
    txWith({ insertError: { code: '23505', constraint: 'payment_attempts_one_in_flight' } });
    expect(await collectInvoice(input)).toMatchObject({ result: 'refused', code: 'ATTEMPT_IN_FLIGHT' });
  });

  it('refuses a draft for a telemarketing engagement', async () => {
    factsMock.loadPayableFacts.mockResolvedValue({ facts: { engagement: { salesChannel: 'telemarketing' } } });
    factsMock.lockEngagementBillingFacts.mockResolvedValue({ salesChannel: 'telemarketing' });
    txWith({});
    expect(await collectInvoice(input)).toMatchObject({ result: 'refused', code: 'DRAFT_BLOCKED_TELEMARKETING' });
  });

  it('refuses INVOICE_CHANGED when the locked invoice status differs from the first read', async () => {
    const { inserts } = txWith({ invoiceRow: { ...invoice, status: 'void' } });
    expect(await collectInvoice(input)).toMatchObject({ result: 'refused', code: 'INVOICE_CHANGED' });
    expect(inserts.find((row) => 'method' in row)).toBeUndefined();
    const audit = inserts.find((row) => row.action === 'payment_collection_refused')!;
    expect(JSON.parse(audit.details as string)).toEqual({ code: 'INVOICE_CHANGED', method: 'demand_draft' });
  });

  it('refuses INVOICE_CHANGED when the locked invoice has a different engagement', async () => {
    const { inserts } = txWith({ invoiceRow: { ...invoice, serviceEngagementId: 'e2' } });
    expect(await collectInvoice(input)).toMatchObject({ result: 'refused', code: 'INVOICE_CHANGED' });
    expect(inserts.find((row) => 'method' in row)).toBeUndefined();
  });

  it('rethrows a unique violation on a different constraint', async () => {
    txWith({ insertError: { code: '23505', constraint: 'something_else' } });
    await expect(collectInvoice(input)).rejects.toMatchObject({ code: '23505' });
  });

  it('keeps bank fields out of both audit rows', async () => {
    const created = txWith({});
    await collectInvoice(input);
    const createdAudit = created.inserts.find((row) => row.action === 'payment_attempt_created')!;
    expect(Object.keys(JSON.parse(createdAudit.details as string)).sort()).toEqual(['amount_cents', 'attempt_id', 'attempt_number', 'authorization_id', 'method']);

    readinessMock.decideInvoicePayable.mockReturnValue({ payable: false, blockers: [{ kind: 'no_services_rendered' }] });
    const refused = txWith({});
    await collectInvoice(input);
    const refusedAudit = refused.inserts.find((row) => row.action === 'payment_collection_refused')!;
    expect(Object.keys(JSON.parse(refusedAudit.details as string)).sort()).toEqual(['code', 'method']);
  });

  it('refuses NO_AUTHORIZATION when there is no active authorization row', async () => {
    const { inserts } = txWith({ authorization: [] });
    expect(await collectInvoice(input)).toMatchObject({ result: 'refused', code: 'NO_AUTHORIZATION' });
    expect(inserts.find((row) => 'method' in row)).toBeUndefined();
  });

  it('refuses an audited NOTICE_MISSING when no advance notice is recorded for the invoice', async () => {
    const { inserts } = txWith({ notice: [] });
    expect(await collectInvoice(input)).toEqual({
      result: 'refused',
      code: 'NOTICE_MISSING',
      reason: 'No advance notice is recorded for this invoice. Re-send the notice before collecting',
    });
    expect(inserts.find((row) => 'method' in row)).toBeUndefined();
    const audit = inserts.find((row) => row.action === 'payment_collection_refused')!;
    expect(JSON.parse(audit.details as string)).toEqual({ code: 'NOTICE_MISSING', method: 'demand_draft' });
  });

  it('treats an unreadable notice date as no notice', async () => {
    txWith({ notice: [{ details: JSON.stringify({ earliest_collection_date: 'soon' }) }] });
    expect(await collectInvoice(input)).toMatchObject({ result: 'refused', code: 'NOTICE_MISSING' });
  });

  it('blocks until the stored notice date when it is later than issue time plus the hold', async () => {
    const { inserts } = txWith({ notice: [noticeRow('2027-03-25')] });
    expect(await collectInvoice(input)).toMatchObject({ result: 'refused', code: 'HOLD_ACTIVE', reason: 'Advance notice period runs until 2027-03-25' });
    expect(inserts.find((row) => 'method' in row)).toBeUndefined();
  });

  it('still waits for the promised date after the hold setting is lowered', async () => {
    // Issued 2027-03-01 under a 14-day hold (notice promised 2027-03-15); the setting is now 10 days.
    txWith({ notice: [noticeRow('2027-03-15', 14)] });
    expect(await collectInvoice({ ...input, now: new Date('2027-03-13T12:00:00.000Z') })).toMatchObject({ result: 'refused', code: 'HOLD_ACTIVE' });

    const { inserts } = txWith({ notice: [noticeRow('2027-03-15', 14)] });
    const out = await collectInvoice({ ...input, now: new Date('2027-03-15T00:00:00.000Z') });
    expect(out).toMatchObject({ result: 'created', holdUntil: new Date('2027-03-15T00:00:00.000Z') });
    expect(inserts.find((row) => 'method' in row)).toMatchObject({ holdUntil: new Date('2027-03-15T00:00:00.000Z') });
  });

  it('refuses an audited AMOUNT_CHANGED before inserting an attempt when the balance differs from the confirmed amount', async () => {
    const { inserts } = txWith({ entries: [{ kind: 'payment', amountCents: 5000, receivedAt: NOW }] });
    expect(await collectInvoice(input)).toEqual({
      result: 'refused',
      code: 'AMOUNT_CHANGED',
      reason: 'The amount changed since you opened this page. Reload and confirm again',
    });
    expect(inserts.find((row) => 'method' in row)).toBeUndefined();
    const audit = inserts.find((row) => row.action === 'payment_collection_refused')!;
    expect(JSON.parse(audit.details as string)).toEqual({ code: 'AMOUNT_CHANGED', method: 'demand_draft' });
  });

  it('charges the live balance after a partial payment when that is the amount confirmed', async () => {
    const { inserts } = txWith({ entries: [{ kind: 'payment', amountCents: 5000, receivedAt: NOW }] });
    expect(await collectInvoice({ ...input, expectedAmountCents: 20000 })).toMatchObject({ result: 'created', amountCents: 20000 });
    expect(inserts.find((row) => 'method' in row)).toMatchObject({ amountCents: 20000 });
  });
});

describe('previewCollection', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: 'Top Tier' });
    factsMock.loadPayableFacts.mockResolvedValue({ facts: { engagement: { salesChannel: 'online' } } });
    factsMock.lockEngagementBillingFacts.mockResolvedValue({ salesChannel: 'online' });
    readinessMock.decideInvoicePayable.mockReturnValue({ payable: true });
  });

  it('reports the same decision, opening no transaction and inserting no attempt or audit row', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([invoice]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([{ id: 'auth-1', engagementId: 'e1', status: 'active' }]))
      .mockReturnValueOnce(queryChain([noticeRow()]));
    const out = await previewCollection({ invoiceId: 'inv-1', clientId: 'c1', method: 'demand_draft', now: NOW });
    expect(out).toMatchObject({ result: 'ok', amountCents: 25000 });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('refuses NOTICE_MISSING without a recorded notice', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([invoice]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([{ id: 'auth-1', engagementId: 'e1', status: 'active' }]))
      .mockReturnValueOnce(queryChain([]));
    expect(await previewCollection({ invoiceId: 'inv-1', clientId: 'c1', method: 'demand_draft', now: NOW })).toMatchObject({ result: 'refused', code: 'NOTICE_MISSING' });
  });
});
