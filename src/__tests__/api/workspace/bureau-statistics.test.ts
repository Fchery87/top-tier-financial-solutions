/** A company letter's `bureau` column is a placeholder: no bureau figure counts it. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'staff-1' })) }));

const sent = new Date('2026-12-01T00:00:00Z');
const responded = new Date('2026-12-11T00:00:00Z');
const rows = [
  { bureau: 'experian', outcome: 'verified', escalationPath: 'bureau', sentAt: sent, createdAt: sent, updatedAt: sent, responseReceivedAt: null, round: 1 },
  { bureau: 'experian', outcome: 'deleted', escalationPath: 'collector', sentAt: sent, createdAt: sent, updatedAt: responded, responseReceivedAt: responded, round: 1 },
  { bureau: 'transunion', outcome: 'deleted', escalationPath: null, methodology: 'goodwill', sentAt: sent, createdAt: sent, updatedAt: responded, responseReceivedAt: responded, round: 1 },
  { bureau: 'equifax', outcome: 'deleted', escalationPath: 'cfpb', sentAt: sent, createdAt: sent, updatedAt: responded, responseReceivedAt: responded, round: 2 },
  { bureau: 'transunion', outcome: 'deleted', escalationPath: null, policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }), sentAt: sent, createdAt: sent, updatedAt: responded, responseReceivedAt: responded, round: 2 },
];

beforeEach(() => vi.clearAllMocks());

describe('per-bureau statistics', () => {
  it('leaves company letters and CFPB complaints out of insight response patterns while keeping overall totals', async () => {
    dbMock.select.mockReturnValueOnce(queryChain(rows)).mockReturnValueOnce(queryChain([]));
    const { GET } = await import('@/app/api/workspace/disputes/insights/route');

    const body = await (await GET(new NextRequest('http://localhost/api/workspace/disputes/insights?range=all'))).json();

    expect(body.bureau_response_patterns).toEqual({ experian: { total: 1, avg_response_days: null, deleted_rate: 0, no_response_rate: 0 } });
    expect(body.avg_time_to_deletion_days).toBe(10);
  });

  it('leaves bureau_response_patterns empty when the missing-column fallback query is used', async () => {
    const missingColumn = Object.assign(new Error('column does not exist'), { code: '42703' });
    const failing = queryChain([]);
    (failing as { then: unknown }).then = (_resolve: unknown, reject: (reason: unknown) => void) => reject(missingColumn);
    const fallbackRows = [
      { bureau: 'experian', outcome: 'deleted', round: 1, sentAt: sent, responseReceivedAt: responded, createdAt: sent, updatedAt: responded },
    ];
    dbMock.select
      .mockReturnValueOnce(failing)
      .mockReturnValueOnce(queryChain(fallbackRows))
      .mockReturnValueOnce(queryChain([]));
    const { GET } = await import('@/app/api/workspace/disputes/insights/route');

    const body = await (await GET(new NextRequest('http://localhost/api/workspace/disputes/insights?range=all'))).json();

    expect(body.bureau_response_patterns).toEqual({});
    expect(body.avg_time_to_deletion_days).toBe(10);
  });

  it('leaves company letters and CFPB complaints out of dashboard success by bureau while keeping overall successRate', async () => {
    dbMock.select.mockImplementation((fields?: Record<string, unknown>) =>
      queryChain(fields && 'outcome' in fields ? rows : fields && 'count' in fields ? [{ count: 0 }] : []));
    const { GET } = await import('@/app/api/workspace/stats/route');

    const body = await (await GET()).json();

    expect(body.successByBureau).toEqual({
      transunion: { total: 0, deleted: 0, rate: 0 },
      experian: { total: 1, deleted: 0, rate: 0 },
      equifax: { total: 0, deleted: 0, rate: 0 },
    });
    expect(body.successRate).toBe(80);
    const outcomeFields = dbMock.select.mock.calls.map(call => Object.keys(call[0] ?? {})).find(keys => keys.includes('outcome'));
    expect(outcomeFields).toContain('policyDecision');
  });
});
