import { beforeEach, describe, expect, it, vi } from 'vitest';

const caps = vi.hoisted(() => ({ granted: new Set<string>() }));
const results = vi.hoisted(() => ({ queue: [] as unknown[] }));
const mocks = vi.hoisted(() => ({
  listDocuments: vi.fn(),
  listRequests: vi.fn(),
  sync: vi.fn(),
  hasReportSince: vi.fn(),
}));

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
}));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));
// Each select() takes the next queued result at call time; every chained method returns the same thenable.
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
vi.mock('@/lib/admin-session', () => ({
  requireCapability: vi.fn(async (capability: string) => (caps.granted.has(capability) ? { id: 'staff-1' } : null)),
}));
vi.mock('@/lib/client-documents/store', () => ({ listClientDocuments: mocks.listDocuments }));
vi.mock('@/lib/client-requests/store', () => ({
  listClientRequests: mocks.listRequests,
  loadRequestFacts: vi.fn(),
  hasCreditReportSince: mocks.hasReportSince,
  WAITING_STATUSES: ['open', 'escalated'],
}));
vi.mock('@/lib/compliance-gate-sync', () => ({ syncComplianceGate: mocks.sync }));

import { loadOverviewChecklists, WorkspaceAccessError } from '@/lib/client-workspace/loaders';

const engagement = (id: string, serviceType: string, day: number, lifecycleStage = 'active_dispute_cycle') => ({
  id, serviceType, lifecycleStage, openedAt: new Date(2026, 10, day),
});

/** Queue in loader order: engagements, agreements, then (with an engagement) report count, event, disputes. */
function queue(engagements: unknown[], agreements: unknown[], extras?: { reports?: number; event?: boolean; disputes?: unknown[] }) {
  results.queue = [engagements, agreements];
  if (engagements.length > 0) {
    results.queue.push([{ total: extras?.reports ?? 0 }], extras?.event ? [{ id: 'ev' }] : [], extras?.disputes ?? []);
  }
}

beforeEach(() => {
  vi.resetAllMocks();
  caps.granted = new Set(['clients:read', 'clients:write', 'agreements:read', 'agreements:write']);
  mocks.listDocuments.mockResolvedValue([]);
  mocks.listRequests.mockResolvedValue([]);
  mocks.sync.mockResolvedValue([]);
  mocks.hasReportSince.mockResolvedValue(false);
});

describe('loadOverviewChecklists', () => {
  it('refuses without clients:read', async () => {
    caps.granted.delete('clients:read');
    await expect(loadOverviewChecklists('c1')).rejects.toBeInstanceOf(WorkspaceAccessError);
  });

  it('returns no gates and no steps without an active engagement', async () => {
    queue([], []);
    const result = await loadOverviewChecklists('c1');
    expect(result.gates).toEqual([]);
    expect(result.steps).toEqual([]);
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(result.documents.map((d) => d.status)).toEqual(['missing', 'missing', 'missing']);
  });

  it('loads the gate of every active engagement, in a stable order', async () => {
    queue([engagement('b', 'credit_restoration', 2), engagement('a', 'credit_audit', 9)], []);
    const result = await loadOverviewChecklists('c1');
    expect(mocks.sync).toHaveBeenCalledTimes(2);
    expect(result.gates?.map((gate) => [gate.engagementId, gate.serviceType])).toEqual([['a', 'credit_audit'], ['b', 'credit_restoration']]);
    expect(result.gates?.[0].checks.length).toBeGreaterThan(0);
  });

  it('shows steps for the restoration engagement even when an audit is newer', async () => {
    queue(
      [engagement('a', 'credit_audit', 9, 'ready_for_first_work'), engagement('r', 'credit_restoration', 1, 'active_dispute_cycle')],
      [],
    );
    const result = await loadOverviewChecklists('c1');
    expect(result.steps.map((step) => step.key)).toEqual(['round_sent', 'responses_in', 'report_after_round']);
  });

  it('counts only the selected engagement disputes, plus legacy ones for the single restoration engagement', async () => {
    const sent = new Date(2026, 10, 5);
    const disputes = [
      { serviceEngagementId: 'old', round: 3, status: 'sent', sentAt: sent, responseReceivedAt: null },
      { serviceEngagementId: 'r', round: 1, status: 'sent', sentAt: sent, responseReceivedAt: sent },
      { serviceEngagementId: null, round: 2, status: 'sent', sentAt: sent, responseReceivedAt: null },
      { serviceEngagementId: 'r', round: 3, status: 'sent', sentAt: sent, responseReceivedAt: null, policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }) },
    ];
    queue([engagement('r', 'credit_restoration', 1)], [], { disputes });
    const result = await loadOverviewChecklists('c1');
    expect(result.steps[0]).toEqual({ key: 'round_sent', label: 'Round 2 letters sent', done: true });
    expect(mocks.hasReportSince).toHaveBeenCalledWith({ clientId: 'c1', engagementId: 'r', since: sent });
  });

  it('hides the gate list without agreements:read and withholds attest without agreements:write', async () => {
    caps.granted = new Set(['clients:read']);
    queue([engagement('r', 'credit_restoration', 1)], []);
    const result = await loadOverviewChecklists('c1');
    expect(result.gates).toBeNull();
    expect(result.canAttest).toBe(false);
    expect(result.canWrite).toBe(false);
    expect(mocks.sync).not.toHaveBeenCalled();
  });

  it('maps write capabilities and the required document statuses', async () => {
    mocks.listDocuments.mockResolvedValue([{ id: 'd1', documentType: 'government_id', reviewStatus: 'accepted', createdAt: new Date(2026, 10, 1) }]);
    mocks.listRequests.mockResolvedValue([{ kind: 'upload_document', status: 'open', documentType: 'proof_of_address' }]);
    queue([engagement('r', 'credit_restoration', 1)], [{ status: 'signed' }]);
    const result = await loadOverviewChecklists('c1');
    expect(result.canAttest).toBe(true);
    expect(result.canWrite).toBe(true);
    expect(result.documents.map((d) => d.status)).toEqual(['accepted', 'requested', 'accepted']);
  });

  describe('stale round note', () => {
    const note = 'Latest round was sent more than 120 days ago; no automatic re-import request will be opened. Ask the client for a new credit report manually.';
    const oldDispute = { serviceEngagementId: 'r', round: 1, status: 'sent', sentAt: new Date(Date.now() - 130 * 86400_000), responseReceivedAt: null };

    it('shows the note for an old round with no report and no open re-import request', async () => {
      queue([engagement('r', 'credit_restoration', 1)], [], { disputes: [oldDispute] });
      expect((await loadOverviewChecklists('c1')).staleRoundNote).toBe(note);
    });

    it('hides it when an upload_credit_report request is open', async () => {
      mocks.listRequests.mockResolvedValue([{ kind: 'upload_credit_report', status: 'open' }]);
      queue([engagement('r', 'credit_restoration', 1)], [], { disputes: [oldDispute] });
      expect((await loadOverviewChecklists('c1')).staleRoundNote).toBeNull();
    });

    it('hides it when a report was imported since, or the round is recent', async () => {
      mocks.hasReportSince.mockResolvedValue(true);
      queue([engagement('r', 'credit_restoration', 1)], [], { disputes: [oldDispute] });
      expect((await loadOverviewChecklists('c1')).staleRoundNote).toBeNull();
      mocks.hasReportSince.mockResolvedValue(false);
      queue([engagement('r', 'credit_restoration', 1)], [], { disputes: [{ ...oldDispute, sentAt: new Date() }] });
      expect((await loadOverviewChecklists('c1')).staleRoundNote).toBeNull();
    });
  });
});
