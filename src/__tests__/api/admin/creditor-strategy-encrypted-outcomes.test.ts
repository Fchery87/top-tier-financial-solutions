import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
// One collection account for 'Acme Bank', as auto-select and triage load it.
const item = vi.hoisted(() => ({
  id: 'item-1', clientId: 'client-1', creditorName: 'Acme Bank', originalCreditor: null, itemType: 'collection', amount: 500,
  dateReported: new Date('2026-01-01'), dateOfFirstDelinquency: null, bureauStatedRemovalDate: null, dateOfLastActivity: null,
  bureau: 'experian', riskSeverity: 'high', creditReportId: 'report-1', creditAccountId: null,
  account: { accountStatus: 'collection', paymentStatus: 'collection', accountType: 'collection', balance: 500 },
}));
vi.mock('@/lib/report-view/effective-items', () => ({ loadEffectiveNegativeItemsWithAccounts: vi.fn(async () => [item]) }));
vi.mock('@/lib/parser-review-gate', () => ({ requireLatestApprovedReportForClient: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/letter-consumer-identity', () => ({ loadClientResidenceState: vi.fn(async () => null) }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: vi.fn() }));
vi.mock('@/lib/cross-bureau-loader', () => ({ loadItemCrossBureauFindings: vi.fn(async () => new Map()) }));
vi.mock('@/lib/item-timeline-loader', () => ({ loadTimelineFindings: vi.fn(async () => []) }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'staff-1' })) }));

const previousKey = process.env.ENCRYPTION_KEY;
beforeAll(() => { process.env.ENCRYPTION_KEY = 'ab'.repeat(32); });
afterAll(() => {
  if (previousKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = previousKey;
});

const row = (creditorName: string | null) => ({ creditorName, methodology: 'factual', itemType: 'collection', outcome: 'deleted' });

describe('readers of dispute_outcomes.creditor_name', () => {
  it('groups encrypted, legacy plaintext and unreadable rows by the readable name', async () => {
    const { encrypt } = await import('@/lib/encryption');
    const intact = String(encrypt('Other Bank'));
    const broken = `${intact.slice(0, -1)}${intact.endsWith('0') ? '1' : '0'}`;
    // Two encryptions of one name differ, so grouping on the stored value would split the creditor.
    const rows = [row(encrypt('Acme Bank')), row(encrypt('Acme Bank')), row('Acme Bank'), row(broken), row(null)];
    dbMock.select.mockReturnValue(queryChain(rows));
    const { GET } = await import('@/app/api/workspace/disputes/insights/creditor-strategies/route');

    const text = await (await GET()).text();

    expect(text).not.toContain('v3:');
    expect(text).not.toContain('decryption-failed');
    const { loadCreditorOutcomeRows } = await import('@/lib/creditor-outcomes');
    expect((await loadCreditorOutcomeRows()).map((outcome) => outcome.creditorName)).toEqual(['Acme Bank', 'Acme Bank', 'Acme Bank', null, null]);
  });

  // Three deletions under one methodology is the least that recommends it: split by ciphertext, none would.
  const history = async () => {
    const { encrypt } = await import('@/lib/encryption');
    const past = () => ({ creditorName: encrypt('Acme Bank'), methodology: 'consumer_law', itemType: 'collection', outcome: 'deleted' });
    dbMock.select.mockReturnValue(queryChain([past(), past(), past()]));
  };
  const request = () => new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify({ clientId: 'client-1' }) });

  it('auto-select recommends the methodology that worked against this creditor', async () => {
    await history();
    const { POST } = await import('@/app/api/workspace/disputes/auto-select/route');

    const body = await (await POST(request())).json();

    expect(body.summary.recommendedMethodology).toBe('consumer_law');
  });

  it('triage reports the methodology that worked against this creditor', async () => {
    await history();
    const { POST } = await import('@/app/api/workspace/disputes/triage/route');

    const body = await (await POST(request())).json();

    expect(body.historicalRecommendations).toEqual({ 'item-1': 'consumer_law' });
  });
});
