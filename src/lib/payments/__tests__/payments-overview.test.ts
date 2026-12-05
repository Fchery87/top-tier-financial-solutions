import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const previewMock = vi.hoisted(() => ({ previewCollection: vi.fn() }));
const authMock = vi.hoisted(() => ({ listMaskedAuthorizations: vi.fn() }));
const configMock = vi.hoisted(() => ({ getPaymentsConfig: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/payments/collect-invoice', () => previewMock);
vi.mock('@/lib/payments/authorization-store', () => authMock);
vi.mock('@/lib/payments/config', () => configMock);
vi.mock('@/lib/payments/ach-processor', () => ({ achProcessor: { configured: false } }));

import { loadClientPayments } from '@/lib/payments/payments-overview';

const NOW = new Date('2027-03-20T12:00:00.000Z');

describe('loadClientPayments', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: 'Top Tier' });
    authMock.listMaskedAuthorizations.mockResolvedValue([{ id: 'a1', last4: '6789' }]);
  });

  it('previews both methods for each pending invoice and lists attempts', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'inv-1', invoiceNumber: 'INV-1', status: 'pending', amount: 25000, issuedAt: new Date('2027-03-01T00:00:00.000Z') }]))
      .mockReturnValueOnce(queryChain([{ id: 'att-1', invoiceId: 'inv-1', method: 'demand_draft', status: 'returned', amountCents: 25000, attemptNumber: 1, holdUntil: NOW, initiatedAt: NOW, returnCode: 'DRAFT_NSF' }]))
      .mockReturnValueOnce(queryChain([]));
    previewMock.previewCollection.mockImplementation(async ({ method }: { method: string }) =>
      method === 'demand_draft' ? { result: 'ok', amountCents: 25000, holdUntil: NOW } : { result: 'refused', code: 'ACH_NOT_AVAILABLE', reason: 'no processor' });
    const out = await loadClientPayments('c1', NOW);
    expect(out.enabled).toBe(true);
    expect(out.achAvailable).toBe(false);
    expect(out.invoices[0].collect.demand_draft).toEqual({ ok: true, holdUntil: NOW.toISOString() });
    expect(out.invoices[0].collect.ach).toMatchObject({ ok: false, code: 'ACH_NOT_AVAILABLE' });
    expect(out.invoices[0].attempts[0]).toMatchObject({ id: 'att-1', returnCode: 'DRAFT_NSF' });
    expect(JSON.stringify(out)).not.toMatch(/accountNumber|routing/i);
  });
});
