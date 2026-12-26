import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import type { SelectionEntry } from '@/lib/next-round';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
const effectiveMock = vi.hoisted(() => ({ loadEffectiveNegativeItems: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/report-view/effective-items', () => effectiveMock);

const now = new Date('2026-12-05T10:00:00Z');
const opened = new Date('2026-01-01T00:00:00Z');
const lockedItem = { id: 'n1', disposition: 'disputable', reportEngagementId: null };
const restoration = { id: 'e1', serviceType: 'credit_restoration', openedAt: opened };
const entry = (negativeItemId: string, bureaus: SelectionEntry['bureaus']): SelectionEntry => ({
  negativeItemId, bureaus, reasonCode: 'not_mine', reasonText: 'Not mine', evidenceDocumentIds: [], addedById: 'u0', addedAt: opened.toISOString(),
});
const draftRow = (selection: SelectionEntry[] = []) => ({ id: 'cycle-1', cycleNumber: 2, itemSelection: JSON.stringify(selection) });
const effectiveItem = (overrides: Record<string, unknown> = {}) => ({ id: 'n1', clientId: 'c1', creditorName: 'Midland', itemType: 'collection', disposition: 'disputable', onTransunion: true, onExperian: true, onEquifax: false, ...overrides });
const addInput = { clientId: 'c1', negativeItemId: 'n1', bureaus: ['transunion', 'experian'] as SelectionEntry['bureaus'], reasonCode: 'not_mine', reasonText: 'Not my account', evidenceDocumentIds: [] as string[], actorUserId: 'u1', now };

/** The rendered WHERE of a query chain's first where() call. */
const renderedWhere = (chain: ReturnType<typeof queryChain>) => new PgDialect().sqlToQuery(chain.where.mock.calls[0][0] as SQL);

function activityOf(insert: ReturnType<typeof queryChain>) {
  return insert.values.mock.calls.map((call) => call[0]).find((value) => value && 'action' in value);
}

describe('next-round store', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  });

  describe('loadDraftCycle', () => {
    it('reads the engagement draft without a lock by default', async () => {
      const chain = queryChain([draftRow([entry('n1', ['experian'])])]);
      dbMock.select.mockReturnValueOnce(chain);
      const { loadDraftCycle } = await import('@/lib/next-round-store');
      await expect(loadDraftCycle('e1')).resolves.toEqual({ id: 'cycle-1', cycleNumber: 2, selection: [entry('n1', ['experian'])] });
      expect(chain.for).not.toHaveBeenCalled();
    });

    it('locks the row with the given executor when asked', async () => {
      const chain = queryChain([]);
      const executor = { select: vi.fn().mockReturnValue(chain) };
      const { loadDraftCycle } = await import('@/lib/next-round-store');
      await expect(loadDraftCycle('e1', executor as never, { lock: true })).resolves.toBeNull();
      expect(executor.select).toHaveBeenCalled();
      expect(dbMock.select).not.toHaveBeenCalled();
      expect(chain.for).toHaveBeenCalledWith('update');
    });
  });

  describe('addToNextRound', () => {
    it('adds the item to the existing draft under a lock and audits it in the same transaction', async () => {
      const itemChain = queryChain([lockedItem]);
      const engagementLock = queryChain([{ id: 'e1' }]);
      const draftChain = queryChain([draftRow([entry('n9', ['equifax'])])]);
      dbMock.select
        .mockReturnValueOnce(itemChain)
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(engagementLock)
        .mockReturnValueOnce(draftChain)
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([]));
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
      const update = queryChain(undefined);
      const insert = queryChain(undefined);
      dbMock.update.mockReturnValue(update);
      dbMock.insert.mockReturnValue(insert);
      const { addToNextRound } = await import('@/lib/next-round-store');

      await expect(addToNextRound(addInput)).resolves.toEqual({ result: 'added', cycleId: 'cycle-1', added: ['transunion', 'experian'], refused: [] });
      expect(itemChain.for).toHaveBeenCalledWith('no key update', expect.anything());
      expect(engagementLock.for).toHaveBeenCalledWith('update');
      expect(draftChain.for).toHaveBeenCalledWith('update');
      expect(effectiveMock.loadEffectiveNegativeItems).toHaveBeenCalledWith({ ids: ['n1'] }, { includeNotDisputing: true });
      const set = update.set.mock.calls[0][0];
      expect(set.updatedAt).toBe(now);
      expect(JSON.parse(set.itemSelection)).toEqual([
        entry('n9', ['equifax']),
        { negativeItemId: 'n1', bureaus: ['transunion', 'experian'], reasonCode: 'not_mine', reasonText: 'Not my account', evidenceDocumentIds: [], addedById: 'u1', addedAt: now.toISOString() },
      ]);
      const activity = activityOf(insert);
      expect(activity).toMatchObject({ action: 'next_round.item_added', subjectType: 'dispute_cycle', subjectId: 'cycle-1', actorUserId: 'u1' });
      expect(JSON.parse(activity.metadata)).toEqual({ cycleId: 'cycle-1', negativeItemId: 'n1', added: ['transunion', 'experian'] });
    });

    it('creates the draft directly with the next cycle number when none exists', async () => {
      const insertCycle = queryChain([{ id: 'new-cycle', cycleNumber: 3 }]);
      const insertActivity = queryChain(undefined);
      dbMock.select
        .mockReturnValueOnce(queryChain([lockedItem]))
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
        .mockReturnValueOnce(queryChain([]))
        // Round 5 went to a collector: only bureau rounds count.
        .mockReturnValueOnce(queryChain([{ round: 2, escalationPath: 'bureau' }, { round: 5, escalationPath: 'collector' }]))
        .mockReturnValueOnce(queryChain([{ value: 1 }]))
        // Nothing billed yet.
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([]));
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
      dbMock.update.mockReturnValue(queryChain(undefined));
      dbMock.insert.mockReturnValueOnce(insertCycle).mockReturnValueOnce(insertActivity);
      const { addToNextRound } = await import('@/lib/next-round-store');

      await expect(addToNextRound(addInput)).resolves.toMatchObject({ result: 'added', cycleId: 'new-cycle' });
      expect(insertCycle.values.mock.calls[0][0]).toMatchObject({ clientId: 'c1', serviceEngagementId: 'e1', cycleNumber: 3, status: 'draft', itemSelection: '[]', createdAt: now, updatedAt: now });
      expect(insertCycle.onConflictDoNothing).toHaveBeenCalled();
    });

    it.each([
      ['a deletion charge', 4, [], 5],
      ['a live invoice', null, [{ disputeRound: 3 }], 4],
    ])('starts above a round that already has %s, even one a company letter used', async (_label, charged, invoiced, expected) => {
      const insertCycle = queryChain([{ id: 'new-cycle', cycleNumber: expected }]);
      const invoiceRounds = queryChain(invoiced);
      dbMock.select
        .mockReturnValueOnce(queryChain([lockedItem]))
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([{ round: 1, escalationPath: 'bureau' }, { round: 3, escalationPath: 'collector' }]))
        .mockReturnValueOnce(queryChain([{ value: 1 }]))
        .mockReturnValueOnce(queryChain([{ value: charged }]))
        .mockReturnValueOnce(invoiceRounds)
        .mockReturnValueOnce(queryChain([]));
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
      dbMock.update.mockReturnValue(queryChain(undefined));
      dbMock.insert.mockReturnValueOnce(insertCycle).mockReturnValueOnce(queryChain(undefined));
      const { addToNextRound } = await import('@/lib/next-round-store');

      await addToNextRound(addInput);

      expect(insertCycle.values.mock.calls[0][0]).toMatchObject({ cycleNumber: expected });
      // A void invoice does not hold its round.
      expect(renderedWhere(invoiceRounds).params).toContain('void');
    });

    it('keeps cycle numbering unaffected by late-removals invoices with negative disputeRound', async () => {
      const insertCycle = queryChain([{ id: 'new-cycle', cycleNumber: 2 }]);
      const invoiceRounds = queryChain([{ disputeRound: 1 }, { disputeRound: -1 }, { disputeRound: -2 }]);
      dbMock.select
        .mockReturnValueOnce(queryChain([lockedItem]))
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([{ round: 1, escalationPath: 'bureau' }]))
        .mockReturnValueOnce(queryChain([{ value: 1 }]))
        .mockReturnValueOnce(queryChain([{ value: 1 }]))
        .mockReturnValueOnce(invoiceRounds)
        .mockReturnValueOnce(queryChain([]));
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
      dbMock.update.mockReturnValue(queryChain(undefined));
      dbMock.insert.mockReturnValueOnce(insertCycle).mockReturnValueOnce(queryChain(undefined));
      const { addToNextRound } = await import('@/lib/next-round-store');

      await addToNextRound(addInput);

      expect(insertCycle.values.mock.calls[0][0]).toMatchObject({ cycleNumber: 2 });
      const where = renderedWhere(invoiceRounds);
      expect(where.sql).toContain('"invoices"."dispute_round" > $');
      expect(where.params).toContain(0);
    });

    it('reads who each dispute went to, so a company letter named only by its type or method is left out', async () => {
      dbMock.select
        .mockReturnValueOnce(queryChain([lockedItem]))
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([{ round: 4, methodology: 'goodwill' }, { round: 6, disputeType: 'debt_validation' }]))
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([]));
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
      dbMock.update.mockReturnValue(queryChain(undefined));
      const insertCycle = queryChain([{ id: 'new-cycle', cycleNumber: 1 }]);
      dbMock.insert.mockReturnValueOnce(insertCycle).mockReturnValueOnce(queryChain(undefined));
      const { addToNextRound } = await import('@/lib/next-round-store');

      await addToNextRound(addInput);

      const fields = dbMock.select.mock.calls.map(call => Object.keys(call[0] ?? {})).find(keys => keys.includes('round'));
      expect(fields).toEqual(expect.arrayContaining(['escalationPath', 'disputeType', 'methodology', 'policyDecision']));
      expect(insertCycle.values.mock.calls[0][0]).toMatchObject({ cycleNumber: 1 });
    });

    it('gives next bureau round 3 for bureau round 2 plus a CFPB complaint numbered 3', async () => {
      const insertCycle = queryChain([{ id: 'new-cycle', cycleNumber: 3 }]);
      dbMock.select
        .mockReturnValueOnce(queryChain([lockedItem]))
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([
          { round: 2, escalationPath: 'bureau', policyDecision: null },
          { round: 3, escalationPath: 'cfpb', policyDecision: null },
          { round: 4, escalationPath: null, policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }) },
        ]))
        .mockReturnValueOnce(queryChain([{ value: 2 }]))
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([]));
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
      dbMock.update.mockReturnValue(queryChain(undefined));
      dbMock.insert.mockReturnValueOnce(insertCycle).mockReturnValueOnce(queryChain(undefined));
      const { addToNextRound } = await import('@/lib/next-round-store');

      await addToNextRound(addInput);

      expect(insertCycle.values.mock.calls[0][0]).toMatchObject({ cycleNumber: 3 });
    });

    it.each([
      ['CFPB-only', [{ round: 3, escalationPath: 'cfpb' }, { round: 4, policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }) }]],
      ['company-only', [{ round: 2, escalationPath: 'collector' }, { round: 4, methodology: 'goodwill' }]],
    ])('starts at bureau round 1 for %s histories when nothing is billed', async (_label, history) => {
      const insertCycle = queryChain([{ id: 'new-cycle', cycleNumber: 1 }]);
      dbMock.select
        .mockReturnValueOnce(queryChain([lockedItem]))
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain(history))
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([]));
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
      dbMock.update.mockReturnValue(queryChain(undefined));
      dbMock.insert.mockReturnValueOnce(insertCycle).mockReturnValueOnce(queryChain(undefined));
      const { addToNextRound } = await import('@/lib/next-round-store');

      await addToNextRound(addInput);

      expect(insertCycle.values.mock.calls[0][0]).toMatchObject({ cycleNumber: 1 });
    });

    describe('stale draft renumbering', () => {
      it('locks engagement FOR UPDATE before the draft and renumbers a stale draft past charged and live-invoiced rounds', async () => {
        const itemChain = queryChain([lockedItem]);
        const engagementLock = queryChain([{ id: 'e1' }]);
        const draftChain = queryChain([{ id: 'cycle-1', cycleNumber: 1, itemSelection: '[]' }]);
        const cyclesMaxChain = queryChain([{ value: null }]);
        dbMock.select
          .mockReturnValueOnce(itemChain)
          .mockReturnValueOnce(queryChain([restoration]))
          .mockReturnValueOnce(engagementLock)
          .mockReturnValueOnce(draftChain)
          // Round 1 won by a company letter was verified and invoiced.
          .mockReturnValueOnce(queryChain([{ value: 1 }]))
          .mockReturnValueOnce(queryChain([{ disputeRound: 1 }]))
          // No dispute row belongs to cycle-1.
          .mockReturnValueOnce(queryChain([]))
          // nextCycleNumber: only the round 1 company letter exists; cycle-1 is excluded from cycles max.
          .mockReturnValueOnce(queryChain([{ round: 1, escalationPath: 'collector', policyDecision: null }]))
          .mockReturnValueOnce(cyclesMaxChain)
          .mockReturnValueOnce(queryChain([]));
        effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
        const renumberUpdate = queryChain(undefined);
        const selectionUpdate = queryChain(undefined);
        dbMock.update.mockReturnValueOnce(renumberUpdate).mockReturnValueOnce(selectionUpdate);
        dbMock.insert.mockReturnValue(queryChain(undefined));
        const { addToNextRound } = await import('@/lib/next-round-store');

        const result = await addToNextRound(addInput);

        expect(result).toMatchObject({ result: 'added', cycleId: 'cycle-1' });
        expect(itemChain.for).toHaveBeenCalledWith('no key update', expect.anything());
        expect(engagementLock.for).toHaveBeenCalledWith('update');
        expect(draftChain.for).toHaveBeenCalledWith('update');
        // Lock order: negative item -> service engagement -> draft cycle.
        expect(dbMock.select.mock.invocationCallOrder[0]).toBeLessThan(dbMock.select.mock.invocationCallOrder[2]);
        expect(dbMock.select.mock.invocationCallOrder[2]).toBeLessThan(dbMock.select.mock.invocationCallOrder[3]);
        // Draft's own id is excluded from max(disputeCycles.cycleNumber).
        const cyclesWhere = renderedWhere(cyclesMaxChain);
        expect(cyclesWhere.sql).toContain('"dispute_cycles"."id" <> $');
        expect(cyclesWhere.params).toContain('cycle-1');
        // Renumbered to 2 in the same transaction.
        expect(renumberUpdate.set).toHaveBeenCalledWith({ cycleNumber: 2, updatedAt: now });
      });

      it('leaves an unaffected draft number unchanged', async () => {
        dbMock.select
          .mockReturnValueOnce(queryChain([lockedItem]))
          .mockReturnValueOnce(queryChain([restoration]))
          .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
          .mockReturnValueOnce(queryChain([{ id: 'cycle-2', cycleNumber: 2, itemSelection: '[]' }]))
          .mockReturnValueOnce(queryChain([{ value: 1 }]))
          .mockReturnValueOnce(queryChain([{ disputeRound: 1 }]))
          .mockReturnValueOnce(queryChain([]));
        effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
        const selectionUpdate = queryChain(undefined);
        dbMock.update.mockReturnValue(selectionUpdate);
        dbMock.insert.mockReturnValue(queryChain(undefined));
        const { addToNextRound } = await import('@/lib/next-round-store');

        await expect(addToNextRound(addInput)).resolves.toMatchObject({ result: 'added', cycleId: 'cycle-2' });
        expect(dbMock.update).toHaveBeenCalledTimes(1);
        expect(selectionUpdate.set.mock.calls[0][0]).not.toHaveProperty('cycleNumber');
      });

      it('leaves a stale draft unchanged when disputes already belong to the cycle', async () => {
        dbMock.select
          .mockReturnValueOnce(queryChain([lockedItem]))
          .mockReturnValueOnce(queryChain([restoration]))
          .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
          .mockReturnValueOnce(queryChain([{ id: 'cycle-1', cycleNumber: 1, itemSelection: '[]' }]))
          .mockReturnValueOnce(queryChain([{ value: 1 }]))
          .mockReturnValueOnce(queryChain([{ disputeRound: 1 }]))
          // A dispute already points to this cycle.
          .mockReturnValueOnce(queryChain([{ id: 'dispute-1' }]))
          .mockReturnValueOnce(queryChain([]));
        effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
        const selectionUpdate = queryChain(undefined);
        dbMock.update.mockReturnValue(selectionUpdate);
        dbMock.insert.mockReturnValue(queryChain(undefined));
        const { addToNextRound } = await import('@/lib/next-round-store');

        await expect(addToNextRound(addInput)).resolves.toMatchObject({ result: 'added', cycleId: 'cycle-1' });
        expect(dbMock.update).toHaveBeenCalledTimes(1);
        expect(selectionUpdate.set.mock.calls[0][0]).not.toHaveProperty('cycleNumber');
      });

      it('does not keep increasing the draft number on repeated calls', async () => {
        const { lockOrCreateDraft } = await import('@/lib/next-round-store');
        // First call: draft round 1 is stale because round 1 was billed -> renumbered to 2.
        dbMock.select
          .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
          .mockReturnValueOnce(queryChain([{ id: 'cycle-1', cycleNumber: 1, itemSelection: '[]' }]))
          .mockReturnValueOnce(queryChain([{ value: 1 }]))
          .mockReturnValueOnce(queryChain([{ disputeRound: 1 }]))
          .mockReturnValueOnce(queryChain([]))
          .mockReturnValueOnce(queryChain([{ round: 1, escalationPath: 'collector', policyDecision: null }]))
          .mockReturnValueOnce(queryChain([{ value: null }]));
        const renumberUpdate = queryChain(undefined);
        dbMock.update.mockReturnValueOnce(renumberUpdate);

        const first = await lockOrCreateDraft(dbMock as never, 'c1', 'e1', now);
        expect(first.cycleNumber).toBe(2);
        expect(renumberUpdate.set).toHaveBeenCalledWith({ cycleNumber: 2, updatedAt: now });

        // Second call: draft now has cycleNumber 2, above billed round 1 -> stays 2 with no update.
        dbMock.select
          .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
          .mockReturnValueOnce(queryChain([{ id: 'cycle-1', cycleNumber: first.cycleNumber, itemSelection: '[]' }]))
          .mockReturnValueOnce(queryChain([{ value: 1 }]))
          .mockReturnValueOnce(queryChain([{ disputeRound: 1 }]));

        const second = await lockOrCreateDraft(dbMock as never, 'c1', 'e1', now);
        expect(second.cycleNumber).toBe(2);
        expect(dbMock.update).toHaveBeenCalledTimes(1);
      });
    });

    it('starts at cycle 1 when the engagement has no disputes or cycles yet', async () => {
      const insertCycle = queryChain([{ id: 'new-cycle', cycleNumber: 1 }]);
      dbMock.select
        .mockReturnValueOnce(queryChain([lockedItem]))
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([]));
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
      dbMock.update.mockReturnValue(queryChain(undefined));
      dbMock.insert.mockReturnValueOnce(insertCycle).mockReturnValueOnce(queryChain(undefined));
      const { addToNextRound } = await import('@/lib/next-round-store');
      await addToNextRound(addInput);
      expect(insertCycle.values.mock.calls[0][0]).toMatchObject({ cycleNumber: 1 });
    });

    it('reuses the draft a concurrent request created when the insert conflicts', async () => {
      const relock = queryChain([draftRow()]);
      dbMock.select
        .mockReturnValueOnce(queryChain([lockedItem]))
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([{ value: 1 }]))
        .mockReturnValueOnce(queryChain([{ value: 1 }]))
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(relock)
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([]));
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
      const update = queryChain(undefined);
      dbMock.update.mockReturnValue(update);
      dbMock.insert.mockReturnValueOnce(queryChain([])).mockReturnValueOnce(queryChain(undefined));
      const { addToNextRound } = await import('@/lib/next-round-store');

      await expect(addToNextRound(addInput)).resolves.toMatchObject({ result: 'added', cycleId: 'cycle-1' });
      expect(relock.for).toHaveBeenCalledWith('update');
      expect(update.where).toHaveBeenCalled();
    });

    it('returns 404 for an item that is not the client\'s', async () => {
      const itemChain = queryChain([]);
      dbMock.select.mockReturnValueOnce(itemChain);
      const { addToNextRound } = await import('@/lib/next-round-store');
      await expect(addToNextRound(addInput)).resolves.toMatchObject({ result: 'rejected', status: 404, code: 'NOT_FOUND' });
      // The lock reads the item by id AND client, so another client's item is not found.
      const where = renderedWhere(itemChain);
      expect(where.sql).toContain('"negative_items"."client_id" = $');
      expect(where.params).toEqual(expect.arrayContaining(['n1', 'c1']));
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('returns 409 NO_ENGAGEMENT when the client has no active credit restoration engagement', async () => {
      dbMock.select
        .mockReturnValueOnce(queryChain([lockedItem]))
        .mockReturnValueOnce(queryChain([{ id: 'audit', serviceType: 'credit_audit', openedAt: opened }]));
      const { addToNextRound } = await import('@/lib/next-round-store');
      await expect(addToNextRound(addInput)).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'NO_ENGAGEMENT' });
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('uses the report\'s engagement when it is set and active', async () => {
      const draftChain = queryChain([draftRow()]);
      dbMock.select
        .mockReturnValueOnce(queryChain([{ ...lockedItem, reportEngagementId: 'e-report' }]))
        .mockReturnValueOnce(queryChain([restoration, { id: 'e-report', serviceType: 'credit_audit', openedAt: new Date('2025-01-01T00:00:00Z') }]))
        .mockReturnValueOnce(queryChain([{ id: 'e-report' }]))
        .mockReturnValueOnce(draftChain)
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([]));
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
      dbMock.update.mockReturnValue(queryChain(undefined));
      dbMock.insert.mockReturnValue(queryChain(undefined));
      const { addToNextRound, resolveRoundEngagement } = await import('@/lib/next-round-store');
      await expect(addToNextRound(addInput)).resolves.toMatchObject({ result: 'added' });
      expect(resolveRoundEngagement([restoration, { id: 'e-report', serviceType: 'credit_audit', openedAt: opened }], 'e-report')).toBe('e-report');
      expect(resolveRoundEngagement([restoration], 'e-closed')).toBe('e1');
      expect(resolveRoundEngagement([
        restoration,
        { id: 'e2', serviceType: 'credit_restoration', openedAt: new Date('2026-06-01T00:00:00Z') },
        { id: 'e3', serviceType: 'credit_audit', openedAt: new Date('2026-09-01T00:00:00Z') },
      ], null)).toBe('e2');
    });

    it('refuses a not-disputing item using the locked row, not the effective read', async () => {
      dbMock.select
        .mockReturnValueOnce(queryChain([{ ...lockedItem, disposition: 'not_disputing' }]))
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
        .mockReturnValueOnce(queryChain([draftRow()]))
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([]));
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem({ disposition: 'disputable' })]);
      dbMock.insert.mockReturnValue(queryChain(undefined));
      const { addToNextRound } = await import('@/lib/next-round-store');
      await expect(addToNextRound(addInput)).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'NOT_DISPUTABLE' });
      expect(dbMock.update).not.toHaveBeenCalled();
    });

    it('counts a staff-corrected bureau flag', async () => {
      dbMock.select
        .mockReturnValueOnce(queryChain([lockedItem]))
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
        .mockReturnValueOnce(queryChain([draftRow()]))
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([]));
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem({ onEquifax: true, correctedFields: ['on_equifax'] })]);
      dbMock.update.mockReturnValue(queryChain(undefined));
      dbMock.insert.mockReturnValue(queryChain(undefined));
      const { addToNextRound } = await import('@/lib/next-round-store');
      await expect(addToNextRound({ ...addInput, bureaus: ['equifax'] })).resolves.toMatchObject({ result: 'added', added: ['equifax'] });
    });

    it('passes partial refusals through and maps NO_BUREAUS to 400 and others to 409', async () => {
      const arrange = (openDisputes: unknown[]) => {
        dbMock.select
          .mockReturnValueOnce(queryChain([lockedItem]))
          .mockReturnValueOnce(queryChain([restoration]))
          .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
          .mockReturnValueOnce(queryChain([draftRow()]))
          .mockReturnValueOnce(queryChain([{ value: null }]))
          .mockReturnValueOnce(queryChain([]))
          .mockReturnValueOnce(queryChain(openDisputes));
      };
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
      dbMock.update.mockReturnValue(queryChain(undefined));
      dbMock.insert.mockReturnValue(queryChain(undefined));
      const { addToNextRound } = await import('@/lib/next-round-store');

      arrange([{ negativeItemId: 'n1', bureau: 'transunion', status: 'sent' }]);
      await expect(addToNextRound({ ...addInput, bureaus: ['transunion', 'experian', 'equifax'] })).resolves.toEqual({
        result: 'added', cycleId: 'cycle-1', added: ['experian'], refused: [{ bureau: 'transunion', code: 'OPEN_DISPUTE' }, { bureau: 'equifax', code: 'NO_BUREAUS' }],
      });

      arrange([]);
      await expect(addToNextRound({ ...addInput, bureaus: ['equifax'] })).resolves.toMatchObject({ result: 'rejected', status: 400, code: 'NO_BUREAUS', refused: [{ bureau: 'equifax', code: 'NO_BUREAUS' }] });

      arrange([{ negativeItemId: 'n1', bureau: 'experian', status: 'ready' }]);
      await expect(addToNextRound({ ...addInput, bureaus: ['experian'] })).resolves.toMatchObject({ result: 'rejected', status: 409, code: 'OPEN_DISPUTE' });
      // A CFPB complaint is told apart by its policy decision, so the query must read it.
      expect(dbMock.select.mock.calls.some(([columns]) => columns && 'negativeItemId' in columns && 'policyDecision' in columns)).toBe(true);
    });

    it('refuses evidence that is not an accepted document of this client', async () => {
      dbMock.select
        .mockReturnValueOnce(queryChain([lockedItem]))
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
        .mockReturnValueOnce(queryChain([draftRow()]))
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([{ id: 'doc-1' }]));
      const { addToNextRound } = await import('@/lib/next-round-store');
      await expect(addToNextRound({ ...addInput, evidenceDocumentIds: ['doc-1', 'doc-2'] })).resolves.toMatchObject({ result: 'rejected', status: 400, code: 'INVALID_VALUE' });
      expect(dbMock.update).not.toHaveBeenCalled();
    });

    it('keeps accepted evidence on the entry', async () => {
      const update = queryChain(undefined);
      dbMock.select
        .mockReturnValueOnce(queryChain([lockedItem]))
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(queryChain([{ id: 'e1' }]))
        .mockReturnValueOnce(queryChain([draftRow()]))
        .mockReturnValueOnce(queryChain([{ value: null }]))
        .mockReturnValueOnce(queryChain([]))
        .mockReturnValueOnce(queryChain([{ id: 'doc-1' }]))
        .mockReturnValueOnce(queryChain([]));
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
      dbMock.update.mockReturnValue(update);
      dbMock.insert.mockReturnValue(queryChain(undefined));
      const { addToNextRound } = await import('@/lib/next-round-store');
      await expect(addToNextRound({ ...addInput, evidenceDocumentIds: ['doc-1', 'doc-1'] })).resolves.toMatchObject({ result: 'added' });
      expect(JSON.parse(update.set.mock.calls[0][0].itemSelection)[0].evidenceDocumentIds).toEqual(['doc-1']);
    });

    it('rethrows a plain error without the driver error', async () => {
      const failing = queryChain([lockedItem]);
      (failing as { then: unknown }).then = (_resolve: unknown, reject: (reason: unknown) => void) => reject(Object.assign(new Error('insert into dispute_cycles values ($1) params: secret'), { code: '57014' }));
      dbMock.select.mockReturnValueOnce(failing);
      const { addToNextRound } = await import('@/lib/next-round-store');
      await expect(addToNextRound(addInput)).rejects.toThrow(/^Adding to the next round failed$/);
    });
  });

  describe('removeFromNextRound', () => {
    const removeInput = { clientId: 'c1', negativeItemId: 'n1', bureaus: ['experian'] as SelectionEntry['bureaus'], actorUserId: 'u1', now };

    it('removes one bureau under a lock, keeps the draft and audits it', async () => {
      const draftChain = queryChain([draftRow([entry('n1', ['transunion', 'experian'])])]);
      dbMock.select
        .mockReturnValueOnce(queryChain([lockedItem]))
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(draftChain);
      const update = queryChain(undefined);
      const insert = queryChain(undefined);
      dbMock.update.mockReturnValue(update);
      dbMock.insert.mockReturnValue(insert);
      const { removeFromNextRound } = await import('@/lib/next-round-store');

      await expect(removeFromNextRound(removeInput)).resolves.toEqual({ result: 'removed', cycleId: 'cycle-1' });
      expect(draftChain.for).toHaveBeenCalledWith('update');
      expect(JSON.parse(update.set.mock.calls[0][0].itemSelection)).toEqual([entry('n1', ['transunion'])]);
      const activity = activityOf(insert);
      expect(activity).toMatchObject({ action: 'next_round.item_removed', subjectType: 'dispute_cycle', subjectId: 'cycle-1' });
      expect(JSON.parse(activity.metadata)).toEqual({ cycleId: 'cycle-1', negativeItemId: 'n1', bureaus: ['experian'] });
    });

    it('keeps the empty draft after removing the last entry', async () => {
      dbMock.select
        .mockReturnValueOnce(queryChain([lockedItem]))
        .mockReturnValueOnce(queryChain([restoration]))
        .mockReturnValueOnce(queryChain([draftRow([entry('n1', ['experian'])])]));
      const update = queryChain(undefined);
      dbMock.update.mockReturnValue(update);
      dbMock.insert.mockReturnValue(queryChain(undefined));
      const { removeFromNextRound } = await import('@/lib/next-round-store');
      await removeFromNextRound({ ...removeInput, bureaus: null });
      expect(update.set.mock.calls[0][0].itemSelection).toBe('[]');
    });

    it.each([
      ['no item', [[], []]],
      ['no draft', [[lockedItem], [restoration], []]],
      ['item not in the round', [[lockedItem], [restoration], [draftRow([entry('n2', ['experian'])])]]],
      ['bureau not in the round', [[lockedItem], [restoration], [draftRow([entry('n1', ['transunion'])])]]],
    ])('returns 404 when there is %s', async (_label, results) => {
      for (const result of results) dbMock.select.mockReturnValueOnce(queryChain(result));
      const { removeFromNextRound } = await import('@/lib/next-round-store');
      await expect(removeFromNextRound(removeInput)).resolves.toMatchObject({ result: 'rejected', status: 404, code: 'NOT_FOUND' });
      expect(dbMock.update).not.toHaveBeenCalled();
      expect(dbMock.insert).not.toHaveBeenCalled();
    });
  });

  describe('removeFromNextRound with a named cycle', () => {
    const input = { clientId: 'c1', negativeItemId: 'n1', cycleId: 'cycle-1', bureaus: null, actorUserId: 'u1', now };

    it('locks that client\'s draft, without choosing one', async () => {
      const draftChain = queryChain([draftRow([entry('n1', ['experian'])])]);
      dbMock.select.mockReturnValueOnce(queryChain([lockedItem])).mockReturnValueOnce(draftChain);
      const update = queryChain(undefined);
      dbMock.update.mockReturnValue(update);
      dbMock.insert.mockReturnValue(queryChain(undefined));
      const { removeFromNextRound } = await import('@/lib/next-round-store');

      await expect(removeFromNextRound(input)).resolves.toEqual({ result: 'removed', cycleId: 'cycle-1' });
      expect(dbMock.select).toHaveBeenCalledTimes(2);
      expect(draftChain.for).toHaveBeenCalledWith('update');
      expect(renderedWhere(draftChain).params).toEqual(expect.arrayContaining(['cycle-1', 'c1', 'draft']));
    });

    it('returns 404 and writes nothing for a cycle that is not the client\'s draft', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([lockedItem])).mockReturnValueOnce(queryChain([]));
      const { removeFromNextRound } = await import('@/lib/next-round-store');

      await expect(removeFromNextRound(input)).resolves.toMatchObject({ status: 404, code: 'NOT_FOUND' });
      expect(dbMock.update).not.toHaveBeenCalled();
    });
  });

  describe('status moves', () => {
    it('markCycleReady only moves a draft', async () => {
      const update = queryChain(undefined);
      dbMock.update.mockReturnValue(update);
      const { markCycleReady } = await import('@/lib/next-round-store');
      await markCycleReady('cycle-1', now);
      expect(update.set).toHaveBeenCalledWith({ status: 'ready', updatedAt: now });
      expect(update.where).toHaveBeenCalledTimes(1);
    });

    it('markCycleSentIfComplete moves a ready cycle in one conditional statement', async () => {
      const update = queryChain(undefined);
      dbMock.update.mockReturnValue(update);
      const { markCycleSentIfComplete } = await import('@/lib/next-round-store');
      await markCycleSentIfComplete('cycle-1', now);
      expect(update.set).toHaveBeenCalledWith({ status: 'sent', updatedAt: now });
      expect(update.where).toHaveBeenCalledTimes(1);
      expect(dbMock.select).not.toHaveBeenCalled();
    });

    it('moveCycleToReady audits the move in the same transaction, only when the cycle moved', async () => {
      const update = queryChain([{ id: 'cycle-1' }]);
      const insert = queryChain(undefined);
      dbMock.update.mockReturnValue(update);
      dbMock.insert.mockReturnValue(insert);
      const { moveCycleToReady } = await import('@/lib/next-round-store');
      await expect(moveCycleToReady({ cycleId: 'cycle-1', actorUserId: 'u1', now })).resolves.toBe(true);
      expect(dbMock.transaction).toHaveBeenCalledTimes(1);
      expect(update.set).toHaveBeenCalledWith({ status: 'ready', updatedAt: now });
      expect(activityOf(insert)).toMatchObject({ actorUserId: 'u1', action: 'dispute_cycle.ready', subjectType: 'dispute_cycle', subjectId: 'cycle-1' });
      // The move touches only the cycle row: no negative item is locked after it.
      expect(dbMock.select).not.toHaveBeenCalled();
    });

    it('moveCycleToReady writes no activity when the cycle was already past draft', async () => {
      dbMock.update.mockReturnValue(queryChain([]));
      const { moveCycleToReady } = await import('@/lib/next-round-store');
      await expect(moveCycleToReady({ cycleId: 'cycle-1', actorUserId: 'u1', now })).resolves.toBe(false);
      expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('moveCycleToSentIfComplete audits the move in the same transaction, only when the cycle moved', async () => {
      const insert = queryChain(undefined);
      dbMock.update.mockReturnValueOnce(queryChain([{ id: 'cycle-1' }])).mockReturnValueOnce(queryChain([]));
      dbMock.insert.mockReturnValue(insert);
      const { moveCycleToSentIfComplete } = await import('@/lib/next-round-store');
      await expect(moveCycleToSentIfComplete({ cycleId: 'cycle-1', actorUserId: 'u1', now })).resolves.toBe(true);
      expect(activityOf(insert)).toMatchObject({ action: 'dispute_cycle.sent', subjectType: 'dispute_cycle', subjectId: 'cycle-1' });
      await expect(moveCycleToSentIfComplete({ cycleId: 'cycle-1', actorUserId: 'u1', now })).resolves.toBe(false);
      expect(dbMock.insert).toHaveBeenCalledTimes(1);
    });
  });

  describe('loadDisputeCycle', () => {
    it('returns the cycle with its parsed selection and the client display name', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([{
        id: 'cycle-1', clientId: 'c1', serviceEngagementId: 'e1', cycleNumber: 2, status: 'draft',
        itemSelection: JSON.stringify([entry('n1', ['experian']), { junk: true }]),
        firstName: 'Jane', lastName: 'Client', email: 'jane@example.com', clientStatus: 'active',
      }]));
      const { loadDisputeCycle } = await import('@/lib/next-round-store');
      await expect(loadDisputeCycle('cycle-1')).resolves.toEqual({
        id: 'cycle-1', clientId: 'c1', serviceEngagementId: 'e1', cycleNumber: 2, status: 'draft',
        selection: [entry('n1', ['experian'])],
        client: { id: 'c1', first_name: 'Jane', last_name: 'Client', email: 'jane@example.com', phone: null, status: 'active' },
      });
    });

    it('returns null for an unknown cycle', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([]));
      const { loadDisputeCycle } = await import('@/lib/next-round-store');
      await expect(loadDisputeCycle('nope')).resolves.toBeNull();
    });
  });

  describe('loadNextRound', () => {
    it('returns an empty list when the client has no draft', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([]));
      const { loadNextRound } = await import('@/lib/next-round-store');
      await expect(loadNextRound('c1')).resolves.toEqual({ engagement_id: null, cycle_id: null, cycle_number: null, items: [], counts: { items: 0, letters: 0 } });
    });

    it('joins the primary engagement draft to effective creditor names and counts letters', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([
        { ...draftRow([entry('n1', ['transunion', 'experian']), entry('gone', ['experian'])]), engagementId: 'e1', serviceType: 'credit_restoration', openedAt: opened },
        { id: 'audit-cycle', cycleNumber: 1, itemSelection: JSON.stringify([entry('n7', ['equifax'])]), engagementId: 'e0', serviceType: 'credit_audit', openedAt: new Date('2026-08-01T00:00:00Z') },
      ]));
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem({ creditorName: 'Midland Funding' })]);
      const { loadNextRound } = await import('@/lib/next-round-store');
      const result = await loadNextRound('c1');
      expect(effectiveMock.loadEffectiveNegativeItems).toHaveBeenCalledWith({ ids: ['n1', 'gone'] }, { includeNotDisputing: true });
      expect(result).toEqual({
        engagement_id: 'e1',
        cycle_id: 'cycle-1',
        cycle_number: 2,
        items: [
          { negative_item_id: 'n1', creditor_name: 'Midland Funding', item_type: 'collection', bureaus: ['transunion', 'experian'], reason_code: 'not_mine', reason_text: 'Not mine', evidence_document_ids: [], added_by_id: 'u0', added_at: opened.toISOString() },
          { negative_item_id: 'gone', creditor_name: null, item_type: null, bureaus: ['experian'], reason_code: 'not_mine', reason_text: 'Not mine', evidence_document_ids: [], added_by_id: 'u0', added_at: opened.toISOString() },
        ],
        counts: { items: 2, letters: 2 },
      });
    });

    it('shows no creditor name for a selection entry naming another client\'s item', async () => {
      dbMock.select.mockReturnValueOnce(queryChain([
        { ...draftRow([entry('n1', ['experian']), entry('foreign', ['experian'])]), engagementId: 'e1', serviceType: 'credit_restoration', openedAt: opened },
      ]));
      effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([
        effectiveItem({ creditorName: 'Midland Funding' }),
        effectiveItem({ id: 'foreign', clientId: 'c2', creditorName: 'Someone Elses Bank', itemType: 'charge_off' }),
      ]);
      const { loadNextRound } = await import('@/lib/next-round-store');
      const result = await loadNextRound('c1');
      expect(result).toMatchObject({ items: [
        { negative_item_id: 'n1', creditor_name: 'Midland Funding' },
        { negative_item_id: 'foreign', creditor_name: null, item_type: null },
      ] });
      expect(JSON.stringify(result)).not.toContain('Someone Elses Bank');
    });

    describe('with more than one active engagement', () => {
      // E1 credit restoration (the primary), E2 credit audit; the report is linked to E2.
      const e1 = restoration;
      const e2 = { id: 'e2', serviceType: 'credit_audit', openedAt: new Date('2026-06-01T00:00:00Z') };
      const e1Draft = { id: 'cycle-e1', cycleNumber: 1, itemSelection: JSON.stringify([entry('n1', ['experian'])]) };
      const e2Draft = { id: 'cycle-e2', cycleNumber: 1, itemSelection: JSON.stringify([entry('n2', ['equifax'])]) };

      it('shows the report engagement draft, where adds from that report go, when given report_id', async () => {
        const reportChain = queryChain([{ serviceEngagementId: 'e2' }]);
        dbMock.select
          .mockReturnValueOnce(reportChain)
          .mockReturnValueOnce(queryChain([e1, e2]))
          .mockReturnValueOnce(queryChain([e2Draft]));
        effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem({ id: 'n2', creditorName: 'Portfolio' })]);
        const { loadNextRound } = await import('@/lib/next-round-store');
        await expect(loadNextRound('c1', { reportId: 'r-e2' })).resolves.toMatchObject({
          engagement_id: 'e2', cycle_id: 'cycle-e2', items: [{ negative_item_id: 'n2', creditor_name: 'Portfolio' }], counts: { items: 1, letters: 1 },
        });
        expect(reportChain.where).toHaveBeenCalledTimes(1);
      });

      it('agrees with addToNextRound on the engagement for the same report', async () => {
        const { resolveRoundEngagement } = await import('@/lib/next-round-store');
        expect(resolveRoundEngagement([e1, e2], 'e2')).toBe('e2');
      });

      it('shows the primary (credit restoration) draft without report_id', async () => {
        dbMock.select.mockReturnValueOnce(queryChain([
          { ...e2Draft, engagementId: 'e2', serviceType: 'credit_audit', openedAt: e2.openedAt },
          { ...e1Draft, engagementId: 'e1', serviceType: 'credit_restoration', openedAt: e1.openedAt },
        ]));
        effectiveMock.loadEffectiveNegativeItems.mockResolvedValue([effectiveItem()]);
        const { loadNextRound } = await import('@/lib/next-round-store');
        await expect(loadNextRound('c1')).resolves.toMatchObject({ engagement_id: 'e1', cycle_id: 'cycle-e1', items: [{ negative_item_id: 'n1' }] });
      });

      it('returns the resolved engagement with an empty list when that engagement has no draft yet', async () => {
        dbMock.select
          .mockReturnValueOnce(queryChain([{ serviceEngagementId: 'e2' }]))
          .mockReturnValueOnce(queryChain([e1, e2]))
          .mockReturnValueOnce(queryChain([]));
        const { loadNextRound } = await import('@/lib/next-round-store');
        await expect(loadNextRound('c1', { reportId: 'r-e2' })).resolves.toEqual({ engagement_id: 'e2', cycle_id: null, cycle_number: null, items: [], counts: { items: 0, letters: 0 } });
      });

      it('refuses a report that belongs to another client', async () => {
        const reportChain = queryChain([]);
        dbMock.select.mockReturnValueOnce(reportChain);
        const { loadNextRound } = await import('@/lib/next-round-store');
        await expect(loadNextRound('c1', { reportId: 'someone-elses' })).resolves.toEqual({ result: 'rejected', status: 404, code: 'NOT_FOUND', error: 'Report not found' });
        // The report is read by id AND client, so another client's report is not found.
        const where = renderedWhere(reportChain);
        expect(where.sql).toContain('"credit_reports"."client_id" = $');
        expect(where.params).toEqual(expect.arrayContaining(['someone-elses', 'c1']));
        expect(dbMock.select).toHaveBeenCalledTimes(1);
        expect(effectiveMock.loadEffectiveNegativeItems).not.toHaveBeenCalled();
      });
    });
  });
});
