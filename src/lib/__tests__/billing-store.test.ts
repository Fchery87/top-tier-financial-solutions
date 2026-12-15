vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), transaction: vi.fn() }));

vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  eq: (column: unknown, value: unknown) => ({ op: 'eq', column, value }),
  ne: (column: unknown, value: unknown) => ({ op: 'ne', column, value }),
  and: (...parts: unknown[]) => ({ op: 'and', parts }),
}));
vi.mock('@/db/client', () => ({ db: dbMock }));

import { createInvoice } from '@/lib/billing-store';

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
