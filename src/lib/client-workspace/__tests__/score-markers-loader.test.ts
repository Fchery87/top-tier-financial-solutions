import { beforeEach, describe, expect, it, vi } from 'vitest';

const caps = vi.hoisted(() => ({ granted: true }));
const results = vi.hoisted(() => ({ queue: [] as unknown[] }));

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
}));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock('@/db/client', () => ({
  db: {
    select: () => {
      const result = results.queue.shift();
      const chain: Record<string, unknown> = { then: (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve) };
      for (const method of ['from', 'where', 'orderBy', 'limit', 'groupBy']) chain[method] = () => chain;
      return chain;
    },
  },
}));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: vi.fn() }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => (caps.granted ? { id: 'staff-1' } : null)) }));
vi.mock('@/lib/client-documents/store', () => ({ listClientDocuments: vi.fn() }));
vi.mock('@/lib/client-requests/store', () => ({ listClientRequests: vi.fn(), loadRequestFacts: vi.fn(), hasCreditReportSince: vi.fn(), WAITING_STATUSES: ['open'] }));
vi.mock('@/lib/compliance-gate-sync', () => ({ syncComplianceGate: vi.fn() }));

import { loadClientScoreMarkers, WorkspaceAccessError } from '@/lib/client-workspace/loaders';

beforeEach(() => {
  caps.granted = true;
  results.queue = [];
});

describe('loadClientScoreMarkers', () => {
  it('uses the earliest sent date per round, skips unsent disputes and maps deletions', async () => {
    results.queue = [
      [
        { round: 1, sentAt: new Date('2026-01-09T00:00:00Z'), status: 'sent' },
        { round: 1, sentAt: new Date('2026-01-05T00:00:00Z'), status: 'sent' },
        { round: 2, sentAt: new Date('2026-02-01T00:00:00Z'), status: 'withdrawn' },
        { round: null, sentAt: new Date('2026-03-01T00:00:00Z'), status: 'sent' },
        { round: 3, sentAt: new Date('2026-04-01T00:00:00Z'), status: 'sent', methodology: 'goodwill' },
        { round: 4, sentAt: new Date('2026-04-10T00:00:00Z'), status: 'sent', escalationPath: 'cfpb' },
        { round: 5, sentAt: new Date('2026-04-20T00:00:00Z'), status: 'sent', policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }) },
      ],
      [{ responseDate: new Date('2026-02-10T00:00:00Z'), creditorName: 'Midland' }],
    ];
    // The round-less dispute counts as round 1 but is later than the 01-05 send, so it adds no marker.
    expect(await loadClientScoreMarkers('c1')).toEqual([
      { date: '2026-01-05', kind: 'round', label: 'Round 1 sent' },
      { date: '2026-02-10', kind: 'deletion', label: 'Deleted: Midland' },
    ]);
  });

  it('refuses without clients:read', async () => {
    caps.granted = false;
    await expect(loadClientScoreMarkers('c1')).rejects.toBeInstanceOf(WorkspaceAccessError);
  });
});
