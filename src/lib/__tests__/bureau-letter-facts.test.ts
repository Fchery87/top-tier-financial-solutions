import { beforeEach, describe, expect, it, vi } from 'vitest';
import { creditAccounts, disputeOutcomes, disputes, negativeItems } from '@/db/schema';

const rows = vi.hoisted(() => ({
  disputes: [] as Record<string, unknown>[],
  outcomes: [] as Record<string, unknown>[],
  negativeItems: [] as Record<string, unknown>[],
  creditAccounts: [] as Record<string, unknown>[],
  queries: 0,
}));
const itemsMock = vi.hoisted(() => vi.fn());
const newFactsMock = vi.hoisted(() => vi.fn());
const documentsMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => {
          rows.queries += 1;
          if (table === disputes) return rows.disputes;
          if (table === disputeOutcomes) return rows.outcomes;
          if (table === negativeItems) return rows.negativeItems;
          if (table === creditAccounts) return rows.creditAccounts;
          return [];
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
  rows.negativeItems = [];
  rows.creditAccounts = [];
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

  it.each([
    ['the dispute row', (number: string) => ({ creditorName: 'First Bank', accountNumber: number })],
    ['the letter snapshot', (number: string) => ({ letterContextSnapshot: JSON.stringify({ items: [{ id: 'item-9', kind: 'tradeline', creditorName: 'First Bank', accountNumber: number }] }) })],
  ])('still asks about an earlier dispute whose number on %s cannot be read', async (_name, recorded) => {
    rows.negativeItems = [{ id: 'item-1', clientId: 'client-1', creditorName: 'Midland', creditAccountId: 'acct-1', creditReportId: 'r2', originalCreditor: null, amount: null }];
    rows.creditAccounts = [{ id: 'acct-1', clientId: 'client-1', creditReportId: 'r2', bureau: 'experian', creditorName: 'Midland', originalCreditor: null, accountNumber: 'XXXX4444', dateOpened: null, balance: null, tradelineKey: null }];
    const possible = async (number: string) => {
      rows.disputes = [dispute({ negativeItemId: 'item-9', itemId: 'item-9', ...recorded(number) })];
      return (await load()).facts['item-1'].possibleEarlier?.length ?? 0;
    };
    expect(await possible('XXXX4444')).toBe(1);
    expect(await possible('XXXX9999')).toBe(0);
    expect(await possible(`v3:lost-key:${'0'.repeat(32)}:${'0'.repeat(32)}:${'ab'.repeat(8)}`)).toBe(1);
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

describe('staff history answers tied to dispute ids', () => {
  const combinedDispute = (id: string, sent: string, extra: Record<string, unknown> = {}) => dispute({
    id,
    negativeItemId: null,
    itemId: null,
    sentAt: new Date(`${sent}T12:00:00.000Z`),
    responseReceivedAt: new Date(`${sent}T12:00:00.000Z`),
    outcome: 'updated',
    letterContextSnapshot: JSON.stringify({ items: [{ id: 'item-1', kind: 'tradeline' }, { id: 'item-2', kind: 'tradeline' }] }),
    ...extra,
  });

  const setupUncertainMatches = () => {
    rows.negativeItems = [
      { id: 'old-1', clientId: 'client-1', creditReportId: 'r1', creditAccountId: 'a1', creditorName: 'Alpha', originalCreditor: null, amount: 50000 },
      { id: 'item-1', clientId: 'client-1', creditReportId: 'r2', creditAccountId: 'a2', creditorName: 'Alpha', originalCreditor: null, amount: 50000 },
    ];
    rows.creditAccounts = [
      { id: 'a1', clientId: 'client-1', creditReportId: 'r1', bureau: 'experian', creditorName: 'Alpha', originalCreditor: null, accountNumber: 'XXXX4321', tradelineKey: null, dateOpened: new Date('2024-03-10'), balance: 50000 },
      { id: 'a2', clientId: 'client-1', creditReportId: 'r2', bureau: 'experian', creditorName: 'Alpha', originalCreditor: null, accountNumber: null, tradelineKey: null, dateOpened: null, balance: 50000 },
    ];
  };

  it('applies earlierResult only when its disputeId matches the last combined dispute', async () => {
    rows.disputes = [combinedDispute('d-comb-1', '2026-10-01')];
    const result = await load({
      staffFacts: { 'item-1': { earlierResult: { disputeId: 'd-comb-1', result: 'verified' } } },
    });
    expect(result.facts['item-1'].earlier[0].outcome).toBe('verified');
  });

  it('refuses earlierResult when a newer combined dispute was sent in between and returns the new dispute ref', async () => {
    rows.disputes = [
      combinedDispute('d-comb-1', '2026-10-01'),
      combinedDispute('d-comb-2', '2026-11-05'),
    ];
    await expect(load({
      staffFacts: { 'item-1': { earlierResult: { disputeId: 'd-comb-1', result: 'verified' } } },
    })).rejects.toMatchObject({
      code: 'BUREAU_TEMPLATE_REFUSED',
      missingFact: 'response result',
      message: expect.stringMatching(/history changed.*11\/5\/2026/i),
      questions: [{
        itemId: 'item-1',
        bureau: 'experian',
        kind: 'earlier_result',
        disputes: [{ id: 'd-comb-2', sentDate: '2026-11-05' }],
        historyChanged: true,
      }],
    });
  });

  it('refuses earlierResult when a newer single-item dispute was sent in between', async () => {
    rows.disputes = [
      combinedDispute('d-comb-1', '2026-10-01'),
      dispute({ id: 'd-single-2', sentAt: new Date('2026-11-05T12:00:00.000Z'), outcome: 'verified' }),
    ];
    await expect(load({
      staffFacts: { 'item-1': { earlierResult: { disputeId: 'd-comb-1', result: 'deleted' } } },
    })).rejects.toMatchObject({
      code: 'BUREAU_TEMPLATE_REFUSED',
      missingFact: 'response result',
      message: expect.stringMatching(/history changed.*11\/5\/2026/i),
      questions: [{
        itemId: 'item-1',
        bureau: 'experian',
        kind: 'earlier_result',
        disputes: [],
        historyChanged: true,
      }],
    });
  });

  it('applies differentItem only when disputeIds match every uncertain match exactly', async () => {
    setupUncertainMatches();
    rows.disputes = [
      dispute({ id: 'u1', negativeItemId: 'old-1', itemId: 'old-1', sentAt: new Date('2026-12-10T12:00:00.000Z'), responseDeadline: new Date('2027-01-09T12:00:00.000Z') }),
      dispute({ id: 'u2', negativeItemId: 'old-1', itemId: 'old-1', sentAt: new Date('2026-12-15T12:00:00.000Z'), responseDeadline: new Date('2027-01-14T12:00:00.000Z') }),
    ];
    const result = await load({
      staffFacts: { 'item-1': { differentItem: { disputeIds: ['u1', 'u2'] } } },
    });
    expect(result.facts['item-1'].possibleEarlier).toEqual([]);
  });

  it('refuses differentItem when a newer uncertain match is uncovered and asks about all uncertain matches again', async () => {
    setupUncertainMatches();
    rows.disputes = [
      dispute({ id: 'u1', negativeItemId: 'old-1', itemId: 'old-1', sentAt: new Date('2026-12-10T12:00:00.000Z'), responseDeadline: new Date('2027-01-09T12:00:00.000Z') }),
      dispute({ id: 'u2', negativeItemId: 'old-1', itemId: 'old-1', sentAt: new Date('2026-12-15T12:00:00.000Z'), responseDeadline: new Date('2027-01-14T12:00:00.000Z') }),
    ];
    await expect(load({
      staffFacts: { 'item-1': { differentItem: { disputeIds: ['u1'] } } },
    })).rejects.toMatchObject({
      code: 'BUREAU_TEMPLATE_REFUSED',
      message: expect.stringMatching(/history changed.*12\/15\/2026/i),
      questions: [{
        itemId: 'item-1',
        bureau: 'experian',
        kind: 'different_item',
        disputes: [
          { id: 'u1', sentDate: '2026-12-10' },
          { id: 'u2', sentDate: '2026-12-15' },
        ],
        historyChanged: true,
      }],
    });
  });

  it('refuses ids from another client without leaking the other client dispute date', async () => {
    rows.disputes = [
      combinedDispute('foreign-1', '2026-07-04', { clientId: 'client-2' }),
    ];
    let caught: unknown;
    try {
      await load({ staffFacts: { 'item-1': { earlierResult: { disputeId: 'foreign-1', result: 'verified' } } } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: 'BUREAU_TEMPLATE_REFUSED', missingFact: 'response result' });
    expect((caught as Error).message).not.toContain('7/4/2026');
    expect((caught as Error).message).not.toContain('foreign-1');

    let caughtDiff: unknown;
    try {
      await load({ staffFacts: { 'item-1': { differentItem: { disputeIds: ['foreign-1'] } } } });
    } catch (error) {
      caughtDiff = error;
    }
    expect(caughtDiff).toMatchObject({ code: 'BUREAU_TEMPLATE_REFUSED' });
    expect((caughtDiff as Error).message).not.toContain('7/4/2026');
    expect((caughtDiff as Error).message).not.toContain('foreign-1');
  });

  it('refuses answers without dispute ids', async () => {
    rows.disputes = [combinedDispute('d-comb-1', '2026-10-01')];
    await expect(load({
      staffFacts: { 'item-1': { earlierResult: { disputeId: '', result: 'verified' } } },
    })).rejects.toMatchObject({ code: 'BUREAU_TEMPLATE_REFUSED', missingFact: 'response result' });

    setupUncertainMatches();
    rows.disputes = [
      dispute({ id: 'u1', negativeItemId: 'old-1', itemId: 'old-1', sentAt: new Date('2026-12-10T12:00:00.000Z'), responseDeadline: new Date('2027-01-09T12:00:00.000Z') }),
    ];
    await expect(load({
      staffFacts: { 'item-1': { differentItem: { disputeIds: [] } } },
    })).rejects.toMatchObject({ code: 'BUREAU_TEMPLATE_REFUSED' });
  });

  it('never emits a different_item question with more dispute ids than MAX_HISTORY_QUESTION_DISPUTE_IDS', async () => {
    const { MAX_HISTORY_QUESTION_DISPUTE_IDS } = await import('@/lib/bureau-letter-templates');
    const { prepareBureauLetter } = await import('@/lib/disputes/bureau-letter-facts');
    setupUncertainMatches();
    rows.disputes = Array.from({ length: MAX_HISTORY_QUESTION_DISPUTE_IDS + 5 }, (_, index) => dispute({
      id: `u-${index + 1}`,
      negativeItemId: 'old-1',
      itemId: 'old-1',
      sentAt: new Date(`2026-10-01T12:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000Z`),
      responseDeadline: new Date('2027-01-09T12:00:00.000Z'),
    }));

    let caught: unknown;
    try {
      await prepareBureauLetter({
        clientId: 'client-1',
        bureau: 'experian',
        items: [{ id: 'item-1', kind: 'tradeline', label: 'Alpha' }],
        reasonCodes: [],
        now: NOW,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: 'BUREAU_TEMPLATE_REFUSED' });
    const questions = (caught as { questions: Array<{ disputes: unknown[] }> }).questions;
    for (const question of questions) {
      expect(question.disputes.length).toBeLessThanOrEqual(MAX_HISTORY_QUESTION_DISPUTE_IDS);
    }
    expect(questions.some(q => q.disputes.length > 0)).toBe(false);
  });
});
