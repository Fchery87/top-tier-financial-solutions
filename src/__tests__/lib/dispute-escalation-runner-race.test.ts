import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { disputes, serviceEngagements } from '@/db/schema';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), transaction: vi.fn() }));
const persist = vi.hoisted(() => vi.fn());
const generate = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/settings-service', () => ({ setSetting: vi.fn() }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
vi.mock('@/lib/ai-letter-generator', () => ({ generateUniqueDisputeLetter: generate }));
vi.mock('@/lib/letter-generation-library', () => ({ selectLibraryForGeneration: async () => null }));
vi.mock('@/lib/disputes/bureau-letter-reasons', () => ({ bureauLetterReasons: async () => ({ reasonCodes: ['verification_required'] }) }));
vi.mock('@/lib/high-risk-claim-gate', () => ({ decideHighRiskClaims: async () => ({ kind: 'approved', policyDecision: { approved: true }, evidencePacketIds: [] }) }));
vi.mock('@/lib/letter-consumer-identity', () => ({ tryLoadLetterConsumerIdentity: async () => ({ ok: true, identity: {} }) }));
vi.mock('@/lib/report-view/effective-items', () => ({
  loadEffectiveNegativeItemsWithAccounts: async () => [{ id: 'item-1', creditorName: 'Example Bank', itemType: 'collection' }],
}));
vi.mock('@/lib/engagement-active', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/engagement-active')>()),
  engagementWrongServiceResponse: async () => null,
}));
vi.mock('@/lib/dispute-draft-generator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dispute-draft-generator')>()),
  persistGeneratedDisputeDraft: persist,
}));

const candidate = {
  id: 'dispute-1', clientId: 'client-1', serviceEngagementId: 'engagement-1', negativeItemId: 'item-1', bureau: 'experian',
  round: 1, status: 'sent', outcome: null, responseReceivedAt: null, escalationReadyAt: new Date('2026-08-01T00:00:00.000Z'),
};

/** What the transaction did, in order. */
let steps: string[];
let locked: unknown[];
let child: unknown[];
let lockedWhere: string;
let written: Record<string, unknown>[];

const tx = {
  select: () => ({
    from: (table: unknown) => {
      let strength = '';
      const node = {
        where(condition: unknown) {
          if (table === disputes && !lockedWhere) lockedWhere = new PgDialect().sqlToQuery(condition as never).sql;
          return node;
        },
        limit: () => node,
        for(value: string) { strength = value; return node; },
        then(resolve: (rows: unknown[]) => unknown) {
          if (table === serviceEngagements) { steps.push(`engagement:${strength}`); return Promise.resolve([{ status: 'active', clientId: 'client-1', serviceType: 'credit_restoration' }]).then(resolve); }
          steps.push(strength ? `dispute:${strength}` : 'child');
          return Promise.resolve(strength ? locked : child).then(resolve);
        },
      };
      return node;
    },
  }),
  update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => { steps.push('update'); written.push(values); } }) }),
};

beforeEach(() => {
  vi.clearAllMocks();
  steps = [];
  written = [];
  locked = [candidate];
  child = [];
  lockedWhere = '';
  dbMock.select.mockReset();
  dbMock.select.mockReturnValueOnce(queryChain([candidate])).mockReturnValue(queryChain([]));
  dbMock.insert.mockReturnValue({ values: async () => undefined });
  dbMock.transaction.mockImplementation(async (callback: (executor: typeof tx) => unknown) => callback(tx));
  generate.mockImplementation(async () => { steps.push('generate'); return { letter: 'Letter', source: 'template' }; });
  persist.mockImplementation(async () => { steps.push('draft'); return { disputeId: 'child-1' }; });
});

const run = async () => (await import('@/lib/dispute-escalation-runner')).runDisputeEscalationAutomation({ dryRun: false });

describe('escalating a dispute that may change while its letter is generated', () => {
  it('locks engagement then dispute after generating, and writes the child and the parent in that transaction', async () => {
    locked = [{ ...candidate, outcome: 'verified' }];

    await expect(run()).resolves.toMatchObject({ escalated: 1, skipped: 0 });

    expect(steps).toEqual(['generate', 'engagement:share', 'dispute:update', 'child', 'draft', 'update']);
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ priorDisputeId: 'dispute-1' }), tx);
    expect(written[0]).toMatchObject({ status: 'escalated', outcome: 'verified' });
    for (const clause of ['"disputes"."status" in', '"disputes"."response_received_at" is null', '"disputes"."escalation_ready_at" <=', '"clients"."archived_at" is null']) {
      expect(lockedWhere).toContain(clause);
    }
  });

  it.each([
    ['the locked row no longer qualifies', () => { locked = []; }],
    ['another run already drafted the next round', () => { child = [{ id: 'child-0' }]; }],
  ])('writes neither when %s', async (_label, arrange) => {
    arrange();

    await expect(run()).resolves.toMatchObject({ escalated: 0, skipped: 1, skip_reasons: [{ dispute_id: 'dispute-1', reason: 'no_longer_eligible' }] });

    expect(persist).not.toHaveBeenCalled();
    expect(written).toEqual([]);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });
});
