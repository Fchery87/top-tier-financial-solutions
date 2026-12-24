import { beforeEach, describe, expect, it, vi } from 'vitest';
import { disputeOutcomes, disputes } from '@/db/schema';

const rows = vi.hoisted(() => ({ disputes: [] as Record<string, unknown>[], outcomes: [] as Record<string, unknown>[], queries: 0 }));
const itemsMock = vi.hoisted(() => vi.fn());
const newFactsMock = vi.hoisted(() => vi.fn());
const documentsMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => {
          rows.queries += 1;
          return table === disputes ? rows.disputes : table === disputeOutcomes ? rows.outcomes : [];
        },
      }),
    }),
  },
}));
vi.mock('@/lib/report-view/effective-items', () => ({ loadEffectiveNegativeItems: itemsMock }));
vi.mock('@/lib/new-facts', () => ({
  loadNewFacts: newFactsMock,
  citedInChain: (chain: Array<{ citedFindings: string | null }>) => new Set(chain.flatMap(entry => entry.citedFindings ? JSON.parse(entry.citedFindings) : [])),
}));
vi.mock('@/lib/client-documents/evidence', () => ({ loadEvidenceDocuments: documentsMock }));

const NOW = new Date('2026-12-23T17:00:00.000Z');
const dispute = (extra: Record<string, unknown> = {}) => ({
  id: 'd1', clientId: 'client-1', bureau: 'experian', negativeItemId: 'item-1', itemKind: 'tradeline', itemId: 'item-1',
  disputeType: 'standard', methodology: 'factual', escalationPath: 'bureau', policyDecision: null, letterContextSnapshot: null,
  sentAt: new Date('2026-10-01T12:00:00.000Z'), responseDeadline: new Date('2026-10-31T12:00:00.000Z'), responseReceivedAt: null,
  outcome: null, trackingNumber: null, citedFindings: null, ...extra,
});
const load = async (extra: Record<string, unknown> = {}) => {
  const { loadBureauLetterFacts } = await import('@/lib/disputes/bureau-letter-facts');
  return loadBureauLetterFacts({ clientId: 'client-1', bureau: 'experian', items: [{ id: 'item-1', kind: 'tradeline', label: 'Alpha' }], reasonCodes: [], now: NOW, ...extra });
};

beforeEach(() => {
  vi.clearAllMocks();
  rows.disputes = [];
  rows.outcomes = [];
  rows.queries = 0;
  itemsMock.mockResolvedValue([]);
  newFactsMock.mockResolvedValue([]);
  documentsMock.mockResolvedValue([]);
});

describe('loadBureauLetterFacts', () => {
  it.each([
    ['a CFPB complaint', { escalationPath: 'cfpb' }],
    ['a CFPB complaint recorded only in its policy decision', { escalationPath: null, policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }) }],
    ['a company letter', { escalationPath: 'collector' }],
    ['another client', { clientId: 'client-2' }],
    ['another bureau', { bureau: 'equifax' }],
    ['an unsent draft', { sentAt: null }],
    ['another item', { negativeItemId: 'item-9', itemId: 'item-9' }],
  ])('leaves out %s', async (_name, extra) => {
    rows.disputes = [dispute(extra)];
    expect((await load()).facts['item-1'].earlier).toEqual([]);
  });

  it('marks only the items staff chose obsolete for', async () => {
    const result = await load({
      items: [{ id: 'item-1', kind: 'tradeline', label: 'Alpha' }, { id: 'item-2', kind: 'tradeline', label: 'Beta' }, { id: 'item-3', kind: 'tradeline', label: 'Gamma' }],
      reasonCodes: ['obsolete', 'wrong_balance'], reasonCodesByItem: { 'item-1': ['obsolete'], 'item-2': ['wrong_balance'] },
    });
    // An item with no codes of its own takes the letter's.
    expect(['item-1', 'item-2', 'item-3'].map(id => result.facts[id].obsoleteChosen)).toEqual([true, false, true]);
  });

  it('finds disputes by item link, item kind and id, and a combined letter snapshot, oldest first', async () => {
    rows.disputes = [
      dispute({ id: 'c', negativeItemId: null, itemId: null, sentAt: new Date('2026-11-05T12:00:00.000Z'), letterContextSnapshot: JSON.stringify({ items: [{ id: 'item-1', kind: 'tradeline' }] }) }),
      dispute({ id: 'a', itemId: null, sentAt: new Date('2026-08-05T12:00:00.000Z') }),
      dispute({ id: 'b', negativeItemId: null, sentAt: new Date('2026-09-05T12:00:00.000Z') }),
    ];
    expect((await load()).facts['item-1'].earlier.map(entry => entry.date)).toEqual(['2026-08-05', '2026-09-05', '2026-11-05']);
  });

  it('takes the recorded per-bureau outcome over the dispute-level one, and keeps deadline and tracking', async () => {
    rows.disputes = [dispute({ outcome: 'updated', trackingNumber: ' TRK-9 ' })];
    rows.outcomes = [
      { disputeId: 'd1', bureau: 'equifax', outcome: 'deleted', createdAt: new Date('2026-12-01') },
      { disputeId: 'd1', bureau: 'experian', outcome: 'verified', createdAt: new Date('2026-11-01') },
    ];
    expect((await load()).facts['item-1'].earlier).toEqual([
      { date: '2026-10-01', outcome: 'verified', deadline: '2026-10-31', trackingNumber: 'TRK-9', methodOfVerification: false },
    ]);
  });

  it('reads no outcome as unanswered, and a response with no result as not recorded', async () => {
    rows.disputes = [dispute({ outcome: 'pending' })];
    expect((await load()).facts['item-1'].earlier[0].outcome).toBe('unanswered');
    rows.disputes = [dispute({ responseReceivedAt: new Date('2026-10-20') })];
    expect((await load()).facts['item-1'].earlier[0].outcome).toBe('result_not_recorded');
  });

  it('marks a method-of-verification request from the stored template, else the dispute type', async () => {
    rows.disputes = [dispute({ letterContextSnapshot: JSON.stringify({ items: [{ id: 'item-1', bureauTemplate: 'method_of_verification' }] }) })];
    expect((await load()).facts['item-1'].earlier[0].methodOfVerification).toBe(true);
    rows.disputes = [dispute({ disputeType: 'method_of_verification' })];
    expect((await load()).facts['item-1'].earlier[0].methodOfVerification).toBe(true);
  });

  it('loads history for all items in a fixed number of queries, and keeps histories apart', async () => {
    rows.disputes = [dispute()];
    const result = await load({ items: [{ id: 'item-1', kind: 'tradeline', label: 'Alpha' }, { id: 'item-2', kind: 'tradeline', label: 'Beta' }] });
    // Disputes, outcomes, and the client's items and accounts to match the dispute item-2 is not named in.
    expect(rows.queries).toBe(4);
    expect(result.facts['item-1'].earlier).toHaveLength(1);
    expect(result.facts['item-2'].earlier).toEqual([]);
  });

  it('keeps staff facts with their own item', async () => {
    const result = await load({
      items: [{ id: 'item-1', kind: 'tradeline', label: 'Alpha' }, { id: 'item-2', kind: 'tradeline', label: 'Beta' }],
      staffFacts: { 'item-2': { frivolousReason: 'Too vague' } },
    });
    expect(result.facts['item-1'].staff).toEqual({});
    expect(result.facts['item-2'].staff).toEqual({ frivolousReason: 'Too vague' });
  });

  it('loads new facts only after a verified result, and encloses the evidence it mentions', async () => {
    newFactsMock.mockResolvedValue([
      { description: 'client-supplied payment record evidence (1 document) not included in an earlier dispute', evidencePacketId: 'p1', documentIds: ['doc-1'] },
      { description: 'The balance is wrong.' },
    ]);
    documentsMock.mockResolvedValue([{ id: 'doc-1', fileType: 'bank_statement', fileName: 'march.pdf' }]);
    rows.disputes = [dispute({ outcome: 'no_response' })];
    expect((await load()).facts['item-1'].newFacts).toEqual([]);
    expect(newFactsMock).not.toHaveBeenCalled();

    rows.disputes = [dispute({ outcome: 'verified', citedFindings: JSON.stringify(['old']) })];
    const result = await load();
    expect(newFactsMock).toHaveBeenCalledWith({ clientId: 'client-1', negativeItemId: 'item-1', bureau: 'experian', cited: new Set(['old']) });
    expect(result.facts['item-1'].newFacts).toEqual(['New documents I have enclosed: payment record evidence (1 document).', 'The balance is wrong.']);
    expect(result.evidence['item-1']).toEqual({ packetIds: ['p1'], documents: [expect.objectContaining({ id: 'doc-1' })] });
  });

  it('does not claim evidence whose documents cannot be loaded', async () => {
    rows.disputes = [dispute({ outcome: 'verified' })];
    newFactsMock.mockResolvedValue([{ description: 'x', evidencePacketId: 'p1', documentIds: ['gone'] }]);
    expect((await load()).facts['item-1'].newFacts).toEqual([]);
  });

  it.each([
    [{ dateOfFirstDelinquency: new Date('2015-01-01') }, 'ended'],
    [{ dateOfFirstDelinquency: new Date('2025-01-01') }, 'not_ended'],
    [{ dateReported: new Date('2015-01-01') }, 'report_date_only'],
  ])('reads the reporting period from the effective item: %j', async (dates, state) => {
    itemsMock.mockResolvedValue([{ id: 'item-1', clientId: 'client-1', itemType: 'collection', ...dates }]);
    expect((await load()).facts['item-1'].reportingPeriod?.state).toBe(state);
  });

  it('compares dates on the business calendar', async () => {
    const result = await load({ now: new Date('2026-12-24T02:00:00.000Z') });
    expect(result.facts['item-1'].today).toBe('2026-12-23');
  });
});
