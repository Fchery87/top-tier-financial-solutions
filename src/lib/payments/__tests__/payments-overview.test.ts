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
      .mockReturnValueOnce(queryChain([{ id: 'att-1', invoiceId: 'inv-1', method: 'demand_draft', status: 'returned', amountCents: 25000, attemptNumber: 1, holdUntil: NOW, initiatedAt: NOW, returnCode: 'DRAFT_NSF', revealOpenedAt: NOW }]))
      .mockReturnValueOnce(queryChain([]));
    previewMock.previewCollection.mockImplementation(async ({ method }: { method: string }) =>
      method === 'demand_draft' ? { result: 'ok', amountCents: 25000, holdUntil: NOW } : { result: 'refused', code: 'ACH_NOT_AVAILABLE', reason: 'no processor' });
    const out = await loadClientPayments('c1', NOW);
    expect(out.enabled).toBe(true);
    expect(out.achAvailable).toBe(false);
    expect(out.invoices[0].collect.demand_draft).toEqual({ ok: true, holdUntil: NOW.toISOString(), amountCents: 25000 });
    expect(out.invoices[0].collect.ach).toMatchObject({ ok: false, code: 'ACH_NOT_AVAILABLE' });
    expect(out.invoices[0].attempts[0]).toMatchObject({ id: 'att-1', returnCode: 'DRAFT_NSF', printFileOpened: true });
    expect(JSON.stringify(out)).not.toMatch(/accountNumber|routing/i);
  });

  const invRow = (id: string, status: string) => ({ id, invoiceNumber: id, status, amount: 25000, issuedAt: null });

  it('takes balance from the ACH preview when the draft is refused', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([invRow('inv-1', 'pending')])).mockReturnValueOnce(queryChain([]));
    previewMock.previewCollection.mockImplementation(async ({ method }: { method: string }) =>
      method === 'ach' ? { result: 'ok', amountCents: 10000, holdUntil: NOW } : { result: 'refused', code: 'X', reason: 'no' });
    const out = await loadClientPayments('c1', NOW);
    expect(out.invoices[0].balanceCents).toBe(10000);
    expect(out.invoices[0].amountCents).toBe(25000);
    expect(out.invoices[0].collect.ach).toMatchObject({ ok: true, amountCents: 10000 });
  });

  it('has a null balance when neither preview is ok', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([invRow('inv-1', 'pending')])).mockReturnValueOnce(queryChain([]));
    previewMock.previewCollection.mockResolvedValue({ result: 'refused', code: 'X', reason: 'no' });
    const out = await loadClientPayments('c1', NOW);
    expect(out.invoices[0].balanceCents).toBeNull();
  });

  it('excludes non-pending invoices without attempts and flags those with attempts', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([invRow('paid-none', 'paid'), invRow('paid-att', 'paid')]))
      .mockReturnValueOnce(queryChain([{ id: 'att-1', invoiceId: 'paid-att', method: 'ach', status: 'settled', amountCents: 25000, attemptNumber: 1, holdUntil: NOW, initiatedAt: NOW, returnCode: null, revealOpenedAt: null }]));
    const out = await loadClientPayments('c1', NOW);
    expect(out.invoices.map((i) => i.invoiceId)).toEqual(['paid-att']);
    expect(out.invoices[0].attempts[0].printFileOpened).toBe(false);
    expect(out.invoices[0].balanceCents).toBeNull();
    expect(out.invoices[0].collect.ach).toMatchObject({ ok: false, code: 'INVOICE_NOT_PENDING' });
    expect(out.invoices[0].collect.demand_draft).toMatchObject({ ok: false, code: 'INVOICE_NOT_PENDING' });
    expect(previewMock.previewCollection).not.toHaveBeenCalled();
  });
});
