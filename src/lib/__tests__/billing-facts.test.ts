import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const syncMock = vi.hoisted(() => vi.fn());

vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  eq: (column: unknown, value: unknown) => ({ op: 'eq', column, value }),
  and: (...parts: unknown[]) => ({ op: 'and', parts }),
}));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/compliance-gate-sync', () => ({ syncComplianceGate: syncMock }));

import { loadPayableFacts, qualifyingEventFor } from '@/lib/billing-facts';

const now = new Date('2027-01-01T00:00:00.000Z');
const engagementRow = {
  clientId: 'client-1',
  serviceType: 'credit_restoration',
  status: 'active',
  salesChannel: 'online',
  servicePeriodEndsAt: null,
  resultsAchievedAt: null,
  resultsVerificationReportDate: null,
  resultsVerifiedAt: null,
};

function eventTypesQueried(eventChain: Record<string, unknown>): unknown[] {
  const clause = (eventChain.where as ReturnType<typeof vi.fn>).mock.calls[0][0] as { parts: Array<{ value: unknown }> };
  return clause.parts.map((part) => part.value);
}

describe('qualifyingEventFor', () => {
  it('bills a credit audit on delivery', () => {
    expect(qualifyingEventFor('credit_audit')).toBe('credit_audit_delivered');
  });

  it('bills credit restoration on the first dispute package', () => {
    expect(qualifyingEventFor('credit_restoration')).toBe('first_dispute_package_submitted');
  });
});

describe('loadPayableFacts', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    syncMock.mockResolvedValue([]);
  });

  function queue(serviceType: string, withInvoice: boolean, lines: unknown[] = []) {
    const eventChain = queryChain([{ id: 'event-1' }]);
    dbMock.select
      .mockReturnValueOnce(queryChain([{ ...engagementRow, serviceType }]))
      .mockReturnValueOnce(eventChain);
    if (withInvoice) dbMock.select.mockReturnValueOnce(queryChain(lines));
    return eventChain;
  }

  it.each([
    ['credit_audit', 'credit_audit_delivered'],
    ['credit_restoration', 'first_dispute_package_submitted'],
  ])('looks up the %s qualifying event', async (serviceType, eventType) => {
    const eventChain = queue(serviceType, false);
    const loaded = await loadPayableFacts('engagement-1', now);

    expect(eventTypesQueried(eventChain)).toContain(eventType);
    expect(loaded?.facts).toMatchObject({ serviceType, engagementId: 'engagement-1', hasServicesRenderedEvent: true, invoiceLines: null });
  });

  it('fills invoiceLines only when an invoice id is given', async () => {
    const lines = [{ lineId: 'line-1', kind: 'deletion', chargeStatus: 'invoiced', chargeInvoiceLineItemId: 'line-1', chargeEngagementId: 'engagement-1' }];
    queue('credit_restoration', true, lines);
    const loaded = await loadPayableFacts('engagement-1', now, 'invoice-1');

    expect(loaded?.facts.invoiceLines).toEqual(lines);
    // engagement, qualifying event, invoice lines: no fee-plan read (client_billing_profiles is retired).
    expect(dbMock.select).toHaveBeenCalledTimes(3);
    expect(loaded).not.toHaveProperty('feePlan');
    expect(loaded?.facts).not.toHaveProperty('feeModel');
  });
});
