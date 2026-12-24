vi.mock('@/lib/disputes/bureau-letter-facts', () => import('@/__tests__/fixtures/bureau-letter-no-history'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { disputes, negativeItems, serviceEngagements, tasks } from '@/db/schema';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), transaction: vi.fn() }));
const persist = vi.hoisted(() => vi.fn());
const generate = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
const selectLibrary = vi.hoisted(() => vi.fn(async () => ({ chosen: { id: 'library-1' } })));
const upsert = vi.hoisted(() => vi.fn());
vi.mock('@/lib/settings-service', () => ({ upsertJsonSetting: upsert }));
const log = vi.hoisted(() => vi.fn());
vi.mock('@/lib/server-logger', () => ({ logServerEvent: log }));
vi.mock('@/lib/ai-letter-generator', () => ({ generateUniqueDisputeLetter: generate }));
vi.mock('@/lib/letter-generation-library', () => ({ selectLibraryForGeneration: selectLibrary }));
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
let disposition: string;
let tasksWritten: Record<string, unknown>[];

const tx = {
  select: () => ({
    from: (table: unknown) => {
      let strength = '';
      const node = {
        where(condition: unknown) {
          if (table === disputes && !lockedWhere) lockedWhere = new PgDialect().sqlToQuery(condition as never).sql;
          return node;
        },
        innerJoin: () => node,
        limit: () => node,
        for(value: string) { strength = value; return node; },
        then(resolve: (rows: unknown[]) => unknown) {
          if (table === negativeItems) { steps.push(`item:${strength}`); return Promise.resolve([{ disposition }]).then(resolve); }
          if (table === serviceEngagements) { steps.push(`engagement:${strength}`); return Promise.resolve([{ status: 'active', clientId: 'client-1', serviceType: 'credit_restoration' }]).then(resolve); }
          steps.push(strength ? `dispute:${strength}` : 'child');
          return Promise.resolve(strength ? locked : child).then(resolve);
        },
      };
      return node;
    },
  }),
  insert: (table: unknown) => ({ values: async (values: Record<string, unknown>) => { expect(table).toBe(tasks); steps.push('task'); tasksWritten.push(values); } }),
  update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => { steps.push('update'); written.push(values); } }) }),
};

beforeEach(() => {
  vi.clearAllMocks();
  steps = [];
  written = [];
  tasksWritten = [];
  disposition = 'disputable';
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

    expect(steps).toEqual(['generate', 'item:update', 'engagement:share', 'dispute:update', 'child', 'draft', 'update', 'task']);
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ priorDisputeId: 'dispute-1' }), tx);
    expect(written[0]).toMatchObject({ status: 'escalated', outcome: 'verified' });
    for (const clause of ['"disputes"."status" in', '"disputes"."response_received_at" is null', '"disputes"."escalation_ready_at" <=', '"clients"."archived_at" is null']) {
      expect(lockedWhere).toContain(clause);
    }
  });

  it('credits no library letter for a follow-up the template writes', async () => {
    const { prepareBureauLetter } = await import('@/lib/disputes/bureau-letter-facts');
    await expect(run()).resolves.toMatchObject({ escalated: 1 });
    expect(selectLibrary).toHaveBeenCalledTimes(1);
    dbMock.select.mockReset();
    dbMock.select.mockReturnValueOnce(queryChain([candidate])).mockReturnValue(queryChain([]));
    vi.mocked(prepareBureauLetter).mockResolvedValueOnce({ facts: {}, templates: { 'item-1': 'missed_deadline' }, warnings: [], followUp: true, enclosures: [], documentIds: [], evidencePacketIds: [] });

    await expect(run()).resolves.toMatchObject({ escalated: 1 });

    expect(selectLibrary).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenLastCalledWith(expect.objectContaining({ selection: undefined }), tx);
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

  it('writes nothing when the item was marked not disputing while the letter was generated', async () => {
    disposition = 'not_disputing';

    await expect(run()).resolves.toMatchObject({ success: true, escalated: 0, skipped: 1, skip_reasons: [{ dispute_id: 'dispute-1', reason: 'not_disputing' }] });

    expect(persist).not.toHaveBeenCalled();
    expect(written).toEqual([]);
    expect(tasksWritten).toEqual([]);
  });

  it('gives each escalated dispute of one client its own review task', async () => {
    dbMock.select.mockReset();
    dbMock.select.mockReturnValueOnce(queryChain([candidate, { ...candidate, id: 'dispute-2' }])).mockReturnValue(queryChain([]));

    await expect(run()).resolves.toMatchObject({ escalated: 2 });

    expect(tasksWritten.map(task => String(task.description).split(' ')[0])).toEqual(['[AUTO_ESCALATION:dispute-1]', '[AUTO_ESCALATION:dispute-2]']);
  });

  const deadlock = () => Object.assign(new Error('deadlock detected'), { cause: { code: '40P01' } });

  it('retries a dispute once after a deadlock, without generating its letter again', async () => {
    persist.mockRejectedValueOnce(deadlock());

    await expect(run()).resolves.toMatchObject({ success: true, errored: 0, escalated: 1 });

    expect(persist).toHaveBeenCalledTimes(2);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(tasksWritten).toHaveLength(1);
  });

  it('counts a dispute that deadlocks twice as an error, with the code', async () => {
    persist.mockRejectedValue(deadlock());

    await expect(run()).resolves.toMatchObject({ success: false, errored: 1, escalated: 0 });

    expect(persist).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ metadata: { code: '40P01' } }));
  });

  it.each(['personal_info', 'inquiry', 'secondary_bureau'])('records that a %s dispute needs manual follow-up, and drafts nothing', async (itemKind) => {
    dbMock.select.mockReset();
    dbMock.select.mockReturnValueOnce(queryChain([{ ...candidate, itemKind, negativeItemId: null }])).mockReturnValue(queryChain([]));

    await expect(run()).resolves.toMatchObject({ escalated: 0, skipped: 1, skip_reasons: [{ dispute_id: 'dispute-1', reason: 'manual_follow_up', item_kind: itemKind }] });

    expect(generate).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it('lets a dry run replace only an earlier dry run, in the write itself', async () => {
    const { runDisputeEscalationAutomation } = await import('@/lib/dispute-escalation-runner');

    await runDisputeEscalationAutomation({ dryRun: true });

    const condition = upsert.mock.calls[0][2].replaceWhen;
    expect(new PgDialect().sqlToQuery(condition).sql).toContain("->> 'dryRun'");
  });

  it('lets a live run replace any earlier record', async () => {
    await run();

    expect(upsert.mock.calls[0][2].replaceWhen).toBeUndefined();
  });

  it('records that a combined letter needs manual follow-up', async () => {
    dbMock.select.mockReset();
    dbMock.select.mockReturnValueOnce(queryChain([{ ...candidate, itemKind: 'tradeline', negativeItemId: null }])).mockReturnValue(queryChain([]));

    await expect(run()).resolves.toMatchObject({ skipped: 1, skip_reasons: [{ dispute_id: 'dispute-1', reason: 'manual_follow_up', item_kind: 'combined' }] });
    expect(generate).not.toHaveBeenCalled();
  });

  it('stores a fixed message for a failed run, never the error text', async () => {
    const { writeDisputeEscalationFailure } = await import('@/lib/dispute-escalation-runner');

    await writeDisputeEscalationFailure(false);

    expect(upsert.mock.calls[0][1]).toMatchObject({ success: false, error: 'The dispute escalation run failed. See the server log.' });
  });

  it('counts a dispute that fails, logs it without its data, goes on, and does not report success', async () => {
    dbMock.select.mockReset();
    dbMock.select.mockReturnValueOnce(queryChain([candidate, { ...candidate, id: 'dispute-2' }])).mockReturnValue(queryChain([]));
    persist.mockRejectedValueOnce(Object.assign(new Error('insert failed, params: Example Bank'), { code: '23505' }));

    await expect(run()).resolves.toMatchObject({ success: false, errored: 1, escalated: 1, skipped: 1, skip_reasons: [{ dispute_id: 'dispute-1', reason: 'error' }] });

    expect(tasksWritten).toHaveLength(1);
    expect(log).toHaveBeenCalledWith({ level: 'error', event: 'server.lib.dispute.escalation.dispute_failed', resourceType: 'dispute', resourceId: 'dispute-1', metadata: { code: '23505' } });
    expect(JSON.stringify(log.mock.calls)).not.toContain('Example Bank');
    expect(upsert.mock.calls[0][1]).toMatchObject({ success: false, errored: 1 });
  });
});
