import { beforeEach, describe, expect, it, vi } from 'vitest';

const loadItemsMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: { select: () => ({ from: async () => [] }) } }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'admin-1', role: 'super_admin' })) }));
vi.mock('@/lib/parser-review-gate', () => ({ requireLatestApprovedReportForClient: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/letter-consumer-identity', () => ({ loadClientResidenceState: vi.fn(async () => null) }));
vi.mock('@/lib/report-view/effective-items', () => ({ loadEffectiveNegativeItemsWithAccounts: loadItemsMock }));

const row = (id: string, o: Record<string, unknown>) => ({
  id, creditorName: `Creditor ${id}`, originalCreditor: null, itemType: 'late_payment', amount: 0, dateReported: new Date('2026-01-01'),
  dateOfFirstDelinquency: null, bureauStatedRemovalDate: null, dateOfLastActivity: null, bureau: 'experian', riskSeverity: 'low',
  account: { accountStatus: 'current', paymentStatus: 'current', accountType: 'credit_card', balance: 0 }, ...o,
});

beforeEach(() => vi.clearAllMocks());

describe('POST /api/workspace/disputes/auto-select', () => {
  it('recommends the derogatory item and leaves a clean current account out', async () => {
    loadItemsMock.mockResolvedValue([
      row('clean', {}),
      row('bad', { itemType: 'collection', amount: 500, account: { accountStatus: 'collection', paymentStatus: 'collection', accountType: 'collection', balance: 500 } }),
    ]);
    const { POST } = await import('@/app/api/workspace/disputes/auto-select/route');

    const response = await POST(new Request('http://localhost/api/workspace/disputes/auto-select', { method: 'POST', body: JSON.stringify({ clientId: 'c1' }) }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.recommended_item_ids).toEqual(['bad']);
    expect(body.summary.recommendedCount).toBe(1);
  });
});
