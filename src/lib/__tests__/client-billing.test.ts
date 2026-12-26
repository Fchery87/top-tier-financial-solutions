import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const loadPayableFactsMock = vi.hoisted(() => vi.fn());
const decideMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/billing-facts', () => ({ loadPayableFacts: loadPayableFactsMock }));
vi.mock('@/lib/billing-readiness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing-readiness')>()),
  decideInvoicePayable: decideMock,
}));

import { loadClientBilling } from '@/lib/client-billing';

const now = new Date('2027-01-10T00:00:00.000Z');
const invoice = (id: string, status: string, engagementId: string | null) => ({
  id,
  invoiceNumber: `INV-${id}`,
  serviceEngagementId: engagementId,
  servicesRenderedEventId: null,
  disputeRound: null,
  amount: 5000,
  description: null,
  dueDate: null,
  createdAt: now,
  status,
});

describe('loadClientBilling payable mapping', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // Facts are tagged with the invoice they were loaded for so the decision can differ per invoice.
    loadPayableFactsMock.mockImplementation(async (engagementId: string, _now: Date, invoiceId?: string) => ({
      clientId: 'client-1',
      gateRecords: [],
      facts: { tag: invoiceId ?? `engagement:${engagementId}` },
    }));
    decideMock.mockImplementation((facts: { tag: string }) =>
      facts.tag === 'inv-ok' ? { payable: true, blockers: [] }
        : { payable: false, blockers: [{ kind: 'pay_per_delete_line_unverified' }] });
  });

  it('maps per-invoice payable and blockers, and only evaluates pending invoices with an engagement', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1' }]))
      .mockReturnValueOnce(queryChain([{ id: 'eng-1', serviceType: 'credit_restoration', status: 'active', openedAt: now }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([
        invoice('inv-ok', 'pending', 'eng-1'),
        invoice('inv-blocked', 'pending', 'eng-1'),
        invoice('inv-paid', 'paid', 'eng-1'),
        invoice('inv-orphan', 'pending', null),
      ]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([]));

    const view = await loadClientBilling('client-1', now);

    const byId = Object.fromEntries(view!.invoices.map((row) => [row.id, row]));
    expect(byId['inv-ok']).toMatchObject({ payable: true, payment_blockers: [] });
    expect(byId['inv-blocked'].payable).toBe(false);
    expect(byId['inv-blocked'].payment_blockers).toHaveLength(1);
    expect(byId['inv-blocked'].payment_blockers[0]).toEqual(expect.any(String));
    expect(byId['inv-paid']).toMatchObject({ payable: false, payment_blockers: [] });
    expect(byId['inv-orphan']).toMatchObject({ payable: false, payment_blockers: [] });
    // Engagement-level read plus one per-invoice read for each of the two pending invoices with an engagement.
    const invoiceIds = loadPayableFactsMock.mock.calls.map((call) => call[2]);
    expect(invoiceIds).toEqual([undefined, 'inv-ok', 'inv-blocked']);
    // The engagement-level decision is reported separately from the per-invoice one.
    expect(view!.engagements[0]).toMatchObject({ payable: false });
    expect(view!.engagements[0].blockers[0].kind).toBe('pay_per_delete_line_unverified');
  });

  it('returns null for an unknown client', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    expect(await loadClientBilling('missing', now)).toBeNull();
  });

  it('never sends a raw negative dispute_round for late-removals invoices', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1' }]))
      .mockReturnValueOnce(queryChain([{ id: 'eng-1', serviceType: 'credit_restoration', status: 'active', openedAt: now }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([
        { ...invoice('inv-r1', 'paid', 'eng-1'), disputeRound: 1 },
        { ...invoice('inv-late', 'pending', 'eng-1'), disputeRound: -1, description: 'Removals verified after their round was billed' },
        { ...invoice('inv-audit', 'paid', 'eng-1'), disputeRound: null },
      ]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([]));

    const view = await loadClientBilling('client-1', now);
    const byId = Object.fromEntries(view!.invoices.map((row) => [row.id, row]));
    expect(byId['inv-r1']).toMatchObject({ dispute_round: 1, late_removals: false });
    expect(byId['inv-late']).toMatchObject({ dispute_round: null, late_removals: true });
    expect(byId['inv-audit']).toMatchObject({ dispute_round: null, late_removals: false });
    expect(view!.invoices.every((row) => row.dispute_round === null || row.dispute_round > 0)).toBe(true);
  });
});
