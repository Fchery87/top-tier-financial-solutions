vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { getBlockingComplianceGateChecks } from '@/lib/compliance-gate';
import type { PayableFacts } from '@/lib/billing-readiness';
import type { LoadedPayableFacts } from '@/lib/billing-facts';
import { READY_GATE_FACTS, gateRecordsFor, queryChain } from '@/__tests__/fixtures/compliance-gate';
import { decrypt, isCiphertextValue } from '@/lib/encryption';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
  transaction: vi.fn(),
}));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const loadPayableFactsMock = vi.hoisted(() => vi.fn());
const lockEngagementMock = vi.hoisted(() => vi.fn());
const headersMock = vi.hoisted(() => vi.fn());
const loadLockedPricesMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('next/headers', () => ({ headers: headersMock }));
vi.mock('@/lib/client-fee-terms-store', () => ({ loadLockedPrices: loadLockedPricesMock }));
vi.mock('@/lib/billing-facts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing-facts')>()),
  loadPayableFacts: loadPayableFactsMock,
  lockEngagementBillingFacts: lockEngagementMock,
}));

const now = new Date('2026-03-10T12:00:00.000Z');
const event = { id: 'event-1', eventType: 'credit_audit_delivered', occurredAt: new Date('2026-03-08T00:00:00.000Z') };

function loaded(options: {
  gateRecords?: ReturnType<typeof gateRecordsFor>;
  engagement?: Partial<PayableFacts['engagement']>;
} = {}): LoadedPayableFacts {
  const gateRecords = options.gateRecords ?? gateRecordsFor();
  return {
    clientId: 'client-1',
    gateRecords,
    facts: {
      blockingGateChecks: getBlockingComplianceGateChecks(gateRecords),
      hasServicesRenderedEvent: true,
      invoiceLines: null,
      serviceType: 'credit_audit',
      engagementId: 'engagement-1',
      engagement: {
        status: 'active',
        closureReason: null,
        salesChannel: 'online',
        servicePeriodEndsAt: null,
        resultsAchievedAt: null,
        resultsVerificationReportDate: null,
        resultsVerifiedAt: null,
        ...options.engagement,
      },
      now,
    },
  };
}

function queueLookups(options: { events?: unknown[]; invoiced?: unknown[]; serviceType?: string } = {}) {
  dbMock.select
    .mockReturnValueOnce(queryChain([{ id: 'engagement-1', serviceType: options.serviceType ?? 'credit_audit' }]))
    .mockReturnValueOnce(queryChain(options.events ?? [event]))
    .mockReturnValueOnce(queryChain(options.invoiced ?? []));
}

function captureTransaction() {
  const tx = { insert: vi.fn() };
  const invoiceInsert = queryChain(undefined);
  const auditInsert = queryChain(undefined);
  const lineInsert = queryChain(undefined);
  tx.insert.mockReturnValueOnce(invoiceInsert).mockReturnValueOnce(auditInsert).mockReturnValueOnce(lineInsert);
  dbMock.transaction.mockImplementationOnce(async (callback: (executor: typeof tx) => Promise<void>) => callback(tx));
  return { invoiceInsert, auditInsert, lineInsert };
}

function createRequest(body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/workspace/billing', {
    method: 'POST',
    body: JSON.stringify({ type: 'invoice', clientId: 'client-1', serviceEngagementId: 'engagement-1', ...body }),
  });
}

describe('POST /api/workspace/billing invoice creation', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 'staff@example.com', role: 'staff' });
    headersMock.mockResolvedValue(new Headers({ 'x-forwarded-for': '127.0.0.1' }));
    loadLockedPricesMock.mockResolvedValue({ deletion: {}, credit_audit: 9900 });
    // The engagement row as re-read under the shared lock inside the invoice transaction.
    lockEngagementMock.mockImplementation(async () => loaded().facts.engagement);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('blocks invoice creation without a qualifying services rendered event', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    queueLookups({ events: [] });

    const response = await POST(createRequest({ amount: 15000 }));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toEqual({
      code: 'SERVICES_RENDERED_EVENT_REQUIRED',
      error: 'A qualifying Services Rendered event is required before an invoice can become payable',
    });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('blocks invoice creation while derived gate checks fail', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    queueLookups();
    loadPayableFactsMock.mockResolvedValue(loaded({
      gateRecords: gateRecordsFor({ ...READY_GATE_FACTS, signedAgreement: { ...READY_GATE_FACTS.signedAgreement!, feeTermsSnapshot: null } }),
    }));

    const response = await POST(createRequest({ amount: 15000 }));
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toEqual({
      code: 'INVOICE_NOT_PAYABLE',
      error: 'This engagement cannot be invoiced yet',
      blockers: [{ kind: 'compliance_gate', message: 'The compliance gate has open checks: Fee terms disclosed.' }],
    });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('refuses a credit_restoration invoice with 409: restoration bills only verified deletion charges, never the engagement-level path', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    queueLookups({ serviceType: 'credit_restoration' });
    loadPayableFactsMock.mockResolvedValue(loaded({
      engagement: { resultsVerifiedAt: now, resultsVerificationReportDate: now },
    }));

    const response = await POST(createRequest({ amount: 15000, feeModel: 'flat_fee', resultVerified: true }));
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.code).toBe('ROUND_INVOICE_REQUIRED');
    expect(body.blockers).toEqual([{
      kind: 'pay_per_delete_line_unverified',
      message: 'Every deletion on this invoice must be verified by staff before it can be charged.',
    }]);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('ignores resultVerified in the body for a telemarketing sale', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    queueLookups();
    loadPayableFactsMock.mockResolvedValue(loaded({ engagement: { salesChannel: 'telemarketing' } }));

    const response = await POST(createRequest({ amount: 15000, resultVerified: true }));
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.blockers.map((blocker: { kind: string }) => blocker.kind)).toEqual(['telemarketing_results_unverified']);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('refuses a second invoice for the same services-rendered event', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    queueLookups({ invoiced: [{ eventId: 'event-1' }] });

    const response = await POST(createRequest({ servicesRenderedEventId: 'event-1', amount: 15000 }));
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.code).toBe('SERVICES_RENDERED_EVENT_ALREADY_INVOICED');
    expect(loadPayableFactsMock).not.toHaveBeenCalled();
  });

  it('refuses to create the invoice when a client cancellation committed after the facts were read', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    queueLookups();
    loadPayableFactsMock.mockResolvedValue(loaded());
    // Under the engagement lock the row now shows the cancellation.
    lockEngagementMock.mockResolvedValue({ ...loaded().facts.engagement, status: 'closed', closureReason: 'cancelled_by_client' });
    const { invoiceInsert } = captureTransaction();

    const response = await POST(createRequest({ amount: 9900 }));
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.code).toBe('INVOICE_NOT_PAYABLE');
    expect(body.blockers).toEqual([expect.objectContaining({ kind: 'engagement_cancelled_by_client' })]);
    expect(invoiceInsert.values).not.toHaveBeenCalled();
  });

  it('maps a concurrent unique violation on the event index to 409', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    queueLookups();
    loadPayableFactsMock.mockResolvedValue(loaded());
    dbMock.transaction.mockRejectedValueOnce({ cause: { code: '23505', constraint: 'invoices_one_open_per_services_rendered_event' } });

    const response = await POST(createRequest({ amount: 9900 }));
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.code).toBe('SERVICES_RENDERED_EVENT_ALREADY_INVOICED');
  });

  it('accepts a staff amount equal to the locked price and links the engagement and event', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    queueLookups();
    loadPayableFactsMock.mockResolvedValue(loaded());
    const { invoiceInsert, auditInsert, lineInsert } = captureTransaction();

    loadLockedPricesMock.mockResolvedValue({ deletion: {}, credit_audit: 9900 });
    const response = await POST(createRequest({ description: 'Audit delivered', amount: 9900 }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.amount).toBe(9900);
    expect(invoiceInsert.values).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'client-1',
      serviceEngagementId: 'engagement-1',
      servicesRenderedEventId: 'event-1',
      amount: 9900,
      status: 'pending',
    }));
    const insertedInvoice = invoiceInsert.values.mock.calls[0][0] as { description: string };
    expect(isCiphertextValue(insertedInvoice.description)).toBe(true);
    expect(decrypt(insertedInvoice.description)).toBe('Audit delivered');
    expect(invoiceInsert.values.mock.calls[0][0]).not.toHaveProperty('billingProfileId');
    expect(lineInsert.values).toHaveBeenCalledWith(expect.objectContaining({
      invoiceId: body.id,
      kind: 'credit_audit',
      amountCents: 9900,
      servicesRenderedEventId: 'event-1',
    }));
    const audit = auditInsert.values.mock.calls[0][0] as { action: string; performedById: string; ipAddress: string; details: string };
    expect(audit).toMatchObject({ action: 'invoice_created', performedById: 'staff-1', ipAddress: '127.0.0.1' });
    expect(JSON.parse(audit.details)).toEqual({
      invoice_number: body.invoice_number,
      amount: 9900,
      amount_source: 'fee_terms',
      readiness_reason: 'payable_decision',
      service_engagement_id: 'engagement-1',
      services_rendered_event_id: 'event-1',
      services_rendered_event_type: 'credit_audit_delivered',
      services_rendered_event_occurred_at: '2026-03-08T00:00:00.000Z',
    });
  });

  it('refuses a credit audit invoice when only a dispute-package event exists', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    // The store filters by the audit event type, so the lookup finds nothing.
    queueLookups({ serviceType: 'credit_audit', events: [] });

    const response = await POST(createRequest({ invoiceServiceType: 'credit_audit', amount: 15000 }));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.code).toBe('SERVICES_RENDERED_EVENT_REQUIRED');
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('creates a credit audit invoice from the delivered event with a credit_audit line priced from locked terms', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    const auditEvent = { id: 'event-9', eventType: 'credit_audit_delivered', occurredAt: new Date('2026-03-09T00:00:00.000Z') };
    queueLookups({ events: [auditEvent] });
    loadPayableFactsMock.mockResolvedValue(loaded());
    loadLockedPricesMock.mockResolvedValue({ deletion: { other: 1000 }, credit_audit: 12500 });
    const { lineInsert, auditInsert } = captureTransaction();

    const response = await POST(createRequest({ invoiceServiceType: 'credit_audit' }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.amount).toBe(12500);
    expect(JSON.parse((auditInsert.values.mock.calls[0][0] as { details: string }).details).amount_source).toBe('fee_terms');
    expect(lineInsert.values).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'credit_audit',
      amountCents: 12500,
      servicesRenderedEventId: 'event-9',
    }));
  });

  it('rejects a non-positive or fractional amount', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');

    for (const amount of [0, -500, 99.5, '9900']) {
      queueLookups();
      loadPayableFactsMock.mockResolvedValue(loaded());
      const response = await POST(createRequest({ amount }));
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.code).toBe('AMOUNT_INVALID');
    }
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('refuses to create an audit invoice without locked fee terms, even when staff enter an amount', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    for (const body of [{}, { amount: 9900 }]) {
      queueLookups();
      loadPayableFactsMock.mockResolvedValue(loaded());
      loadLockedPricesMock.mockResolvedValue(null);

      const response = await POST(createRequest(body));

      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe('FEE_TERMS_REQUIRED');
    }
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('rejects a staff amount that differs from the locked credit audit price', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    queueLookups();
    loadPayableFactsMock.mockResolvedValue(loaded());
    loadLockedPricesMock.mockResolvedValue({ deletion: {}, credit_audit: 12500 });

    const response = await POST(createRequest({ amount: 100 }));

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('AMOUNT_DIFFERS_FROM_FEE_TERMS');
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('retries with a new invoice number after an invoice number collision', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    queueLookups();
    loadPayableFactsMock.mockResolvedValue(loaded());
    dbMock.transaction.mockRejectedValueOnce({ code: '23505', constraint: 'invoices_invoice_number_unique' });
    const { invoiceInsert } = captureTransaction();

    const response = await POST(createRequest({ amount: 9900 }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(dbMock.transaction).toHaveBeenCalledTimes(2);
    expect(body.invoice_number).toMatch(/^INV-2603-[0-9A-F]{10}$/);
    expect(invoiceInsert.values).toHaveBeenCalledWith(expect.objectContaining({ amount: 9900, invoiceNumber: body.invoice_number }));
  });
});
