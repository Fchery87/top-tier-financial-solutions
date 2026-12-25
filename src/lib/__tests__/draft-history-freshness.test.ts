import { beforeEach, describe, expect, it, vi } from 'vitest';
import { creditAccounts, disputeOutcomes, disputes, inquiryDisputes, negativeItems, personalInfoDisputes } from '@/db/schema';
import { DECRYPTION_FAILED } from '@/lib/db-encryption';

const dbState = vi.hoisted(() => ({
  disputes: [] as Record<string, unknown>[],
  outcomes: [] as Record<string, unknown>[],
  negativeItems: [] as Record<string, unknown>[],
  creditAccounts: [] as Record<string, unknown>[],
  inquiries: [] as Record<string, unknown>[],
  personalInfo: [] as Record<string, unknown>[],
  queries: 0,
}));

const decryptDisputeMock = vi.hoisted(() => vi.fn((data: Record<string, unknown>) => data));

vi.mock('@/lib/db-encryption', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db-encryption')>();
  return {
    ...actual,
    decryptDisputeData: (data: Record<string, unknown>) => decryptDisputeMock(data),
  };
});

function makeReader() {
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => {
          dbState.queries += 1;
          if (table === disputes) return dbState.disputes;
          if (table === disputeOutcomes) return dbState.outcomes;
          if (table === negativeItems) return dbState.negativeItems;
          if (table === creditAccounts) return dbState.creditAccounts;
          if (table === inquiryDisputes) return dbState.inquiries;
          if (table === personalInfoDisputes) return dbState.personalInfo;
          return [];
        },
      }),
    }),
  };
}

const sentDispute = (extra: Record<string, unknown> = {}) => ({
  id: 'd-sent-1',
  clientId: 'client-1',
  bureau: 'experian',
  negativeItemId: 'item-1',
  itemKind: 'tradeline',
  itemId: 'item-1',
  disputeType: 'standard',
  methodology: 'factual',
  escalationPath: 'bureau',
  policyDecision: null,
  letterContextSnapshot: null,
  sentAt: new Date('2026-10-01T12:00:00.000Z'),
  responseDeadline: new Date('2026-10-31T12:00:00.000Z'),
  responseReceivedAt: new Date('2026-10-15T12:00:00.000Z'),
  outcome: 'updated',
  trackingNumber: null,
  citedFindings: null,
  creditorName: 'Alpha',
  accountNumber: '****1111',
  ...extra,
});

const combinedSent = (id: string, sentDate: string, extra: Record<string, unknown> = {}) => sentDispute({
  id,
  negativeItemId: null,
  itemId: null,
  sentAt: new Date(`${sentDate}T12:00:00.000Z`),
  letterContextSnapshot: JSON.stringify({
    items: [
      { id: 'item-1', kind: 'tradeline', creditorName: 'Alpha' },
      { id: 'item-2', kind: 'tradeline', creditorName: 'Beta' },
    ],
  }),
  ...extra,
});

const draftRow = (snapshot: string | null, extra: Record<string, unknown> = {}) => ({
  id: 'draft-1',
  clientId: 'client-1',
  bureau: 'experian',
  negativeItemId: 'item-1',
  itemKind: 'tradeline',
  itemId: 'item-1',
  disputeType: 'standard',
  methodology: 'factual',
  escalationPath: 'bureau',
  policyDecision: null,
  creditorName: 'Alpha',
  letterContextSnapshot: snapshot,
  ...extra,
});

const snapshotWithItemFacts = (facts: unknown, itemExtra: Record<string, unknown> = {}) => JSON.stringify({
  version: 1,
  reasonCodes: ['wrong_balance'],
  items: [{
    id: 'item-1',
    kind: 'tradeline',
    bureau: 'experian',
    creditorName: 'Alpha',
    bureauTemplateFacts: JSON.stringify(facts),
    ...itemExtra,
  }],
});

const setupUncertainMatches = () => {
  dbState.negativeItems = [
    { id: 'old-1', clientId: 'client-1', creditReportId: 'r1', creditAccountId: 'a1', creditorName: 'Alpha', originalCreditor: null, amount: 50000 },
    { id: 'item-1', clientId: 'client-1', creditReportId: 'r2', creditAccountId: 'a2', creditorName: 'Alpha', originalCreditor: null, amount: 50000 },
  ];
  dbState.creditAccounts = [
    { id: 'a1', clientId: 'client-1', creditReportId: 'r1', bureau: 'experian', creditorName: 'Alpha', originalCreditor: null, accountNumber: 'XXXX4321', tradelineKey: null, dateOpened: new Date('2024-03-10'), balance: 50000 },
    { id: 'a2', clientId: 'client-1', creditReportId: 'r2', bureau: 'experian', creditorName: 'Alpha', originalCreditor: null, accountNumber: null, tradelineKey: null, dateOpened: null, balance: 50000 },
  ];
};

beforeEach(() => {
  vi.clearAllMocks();
  decryptDisputeMock.mockImplementation((data: Record<string, unknown>) => data);
  dbState.disputes = [];
  dbState.outcomes = [];
  dbState.negativeItems = [];
  dbState.creditAccounts = [];
  dbState.inquiries = [];
  dbState.personalInfo = [];
  dbState.queries = 0;
});

describe('checkDraftHistoryAnswers / assertDraftHistoryAnswersCurrent', () => {
  it('runs zero extra queries for drafts with no history answers or non-bureau drafts', async () => {
    const { checkDraftHistoryAnswers } = await import('@/lib/disputes/draft-history-freshness');
    const issues = await checkDraftHistoryAnswers(makeReader() as never, [
      draftRow(null, { id: 'd-null' }),
      draftRow(JSON.stringify({ version: 1, reasonCodes: ['wrong_balance'], items: [{ id: 'item-1', kind: 'tradeline' }] }), { id: 'd-plain' }),
      draftRow(snapshotWithItemFacts({ wrongField: { field: 'balance', reported: '$500', accurate: '$0' }, frivolousReason: 'Too vague' }), { id: 'd-other-facts' }),
      draftRow(snapshotWithItemFacts({ earlierResult: { disputeId: 'd-comb-1', result: 'verified' } }), { id: 'd-company', escalationPath: 'collector', disputeType: 'debt_validation' }),
    ]);
    expect(issues).toEqual([]);
    expect(dbState.queries).toBe(0);
  });

  it('accepts earlierResult when its dispute is still the last certain earlier dispute and still combined_result', async () => {
    const { checkDraftHistoryAnswers } = await import('@/lib/disputes/draft-history-freshness');
    dbState.disputes = [combinedSent('d-comb-1', '2026-10-01')];
    const issues = await checkDraftHistoryAnswers(makeReader() as never, [
      draftRow(snapshotWithItemFacts({ earlierResult: { disputeId: 'd-comb-1', result: 'verified' } })),
    ]);
    expect(issues).toEqual([]);
  });

  it('refuses earlierResult when a newer dispute was sent after the draft was written', async () => {
    const { assertDraftHistoryAnswersCurrent, STALE_HISTORY_ANSWER_CODE, STALE_HISTORY_ANSWER_MESSAGE } = await import('@/lib/disputes/draft-history-freshness');
    dbState.disputes = [
      combinedSent('d-comb-1', '2026-10-01'),
      sentDispute({ id: 'd-newer', sentAt: new Date('2026-11-05T12:00:00.000Z'), outcome: 'verified' }),
    ];
    await expect(assertDraftHistoryAnswersCurrent(makeReader() as never, [
      draftRow(snapshotWithItemFacts({ earlierResult: { disputeId: 'd-comb-1', result: 'verified' } })),
    ])).rejects.toMatchObject({
      code: STALE_HISTORY_ANSWER_CODE,
      message: STALE_HISTORY_ANSWER_MESSAGE,
    });
  });

  it('refuses earlierResult when the referenced dispute is no longer combined_result', async () => {
    const { checkDraftHistoryAnswers } = await import('@/lib/disputes/draft-history-freshness');
    dbState.disputes = [combinedSent('d-comb-1', '2026-10-01', { outcome: 'no_response' })];
    const issues = await checkDraftHistoryAnswers(makeReader() as never, [
      draftRow(snapshotWithItemFacts({ earlierResult: { disputeId: 'd-comb-1', result: 'verified' } })),
    ]);
    expect(issues).toEqual([{ disputeId: 'draft-1', kind: 'stale' }]);
  });

  it('checks root-level bureauTemplateFacts as well as per-item facts', async () => {
    const { checkDraftHistoryAnswers } = await import('@/lib/disputes/draft-history-freshness');
    dbState.disputes = [combinedSent('d-comb-1', '2026-10-01'), combinedSent('d-comb-2', '2026-11-01')];
    const rootSnapshot = JSON.stringify({
      version: 1,
      reasonCodes: ['wrong_balance'],
      bureauTemplateFacts: JSON.stringify({ earlierResult: { disputeId: 'd-comb-1', result: 'verified' } }),
      items: [{ id: 'item-1', kind: 'tradeline', bureau: 'experian', creditorName: 'Alpha' }],
    });
    const issues = await checkDraftHistoryAnswers(makeReader() as never, [draftRow(rootSnapshot)]);
    expect(issues).toEqual([{ disputeId: 'draft-1', kind: 'stale' }]);
  });

  it('accepts differentItem only when its ids equal the current uncertain matches exactly', async () => {
    const { checkDraftHistoryAnswers } = await import('@/lib/disputes/draft-history-freshness');
    setupUncertainMatches();
    const u1 = sentDispute({ id: 'u1', negativeItemId: 'old-1', itemId: 'old-1', sentAt: new Date('2026-10-01T12:00:00.000Z'), responseDeadline: new Date('2099-01-01T12:00:00.000Z'), responseReceivedAt: null, outcome: null });
    const u2 = sentDispute({ id: 'u2', negativeItemId: 'old-1', itemId: 'old-1', sentAt: new Date('2026-11-01T12:00:00.000Z'), responseDeadline: new Date('2099-02-01T12:00:00.000Z'), responseReceivedAt: null, outcome: null });

    const historyBasis = { disputeIds: [], lastOutcome: null };
    dbState.disputes = [u1];
    expect(await checkDraftHistoryAnswers(makeReader() as never, [
      draftRow(snapshotWithItemFacts({ differentItem: { disputeIds: ['u1'] }, historyBasis })),
    ])).toEqual([]);

    // A second uncertain match was sent after the draft was written -> stale
    dbState.disputes = [u1, u2];
    expect(await checkDraftHistoryAnswers(makeReader() as never, [
      draftRow(snapshotWithItemFacts({ differentItem: { disputeIds: ['u1'] }, historyBasis })),
    ])).toEqual([{ disputeId: 'draft-1', kind: 'stale' }]);
  });

  it('refuses a differentItem draft once the certain history it was written from changes', async () => {
    const { checkDraftHistoryAnswers } = await import('@/lib/disputes/draft-history-freshness');
    setupUncertainMatches();
    const u1 = sentDispute({ id: 'u1', negativeItemId: 'old-1', itemId: 'old-1' });
    const open = { responseReceivedAt: null, outcome: null };
    const c1 = sentDispute({ id: 'c1', sentAt: new Date('2026-10-05T12:00:00.000Z'), ...open });
    const c2 = sentDispute({ id: 'c2', sentAt: new Date('2026-11-05T12:00:00.000Z'), ...open });
    const check = (historyBasis: unknown) => checkDraftHistoryAnswers(makeReader() as never, [
      draftRow(snapshotWithItemFacts({ differentItem: { disputeIds: ['u1'] }, historyBasis })),
    ]);
    const stale = [{ disputeId: 'draft-1', kind: 'stale' }];
    const first = { disputeIds: [], lastOutcome: null };
    const afterC1 = { disputeIds: ['c1'], lastOutcome: 'no_response' };

    // The uncertain match is u1 throughout, so only the certain disputes change.
    dbState.disputes = [u1];
    expect(await check(first)).toEqual([]);
    expect(await check(undefined)).toEqual(stale);
    dbState.disputes = [u1, c1];
    expect(await check(first)).toEqual(stale);
    expect(await check(afterC1)).toEqual([]);
    // Recording that no response came is what the letter says already; a real response is not.
    dbState.disputes = [u1, { ...c1, outcome: 'no_response' }];
    expect(await check(afterC1)).toEqual([]);
    dbState.disputes = [u1, { ...c1, outcome: 'verified' }];
    expect(await check(afterC1)).toEqual(stale);
    dbState.disputes = [u1, c1, c2];
    expect(await check(afterC1)).toEqual(stale);
  });

  it('matches history on the decrypted name, and reports a name it cannot read', async () => {
    const { checkDraftHistoryAnswers } = await import('@/lib/disputes/draft-history-freshness');
    const { encrypt } = await import('@/lib/encryption');
    // Neither inquiry is stored any more, so only the name can link them.
    dbState.disputes = [combinedSent('d-comb-1', '2026-10-01', {
      itemKind: 'inquiry',
      letterContextSnapshot: JSON.stringify({ items: [{ id: 'inq-old', kind: 'inquiry', creditorName: 'Alpha' }, { id: 'inq-x', kind: 'inquiry', creditorName: 'Beta' }] }),
    })];
    const check = (creditorName: string) => checkDraftHistoryAnswers(makeReader() as never, [draftRow(
      snapshotWithItemFacts({ differentItem: { disputeIds: ['d-comb-1'] }, historyBasis: { disputeIds: [], lastOutcome: null } }, { id: 'inq-1', kind: 'inquiry', creditorName }),
      { negativeItemId: null, itemId: 'inq-1', itemKind: 'inquiry' },
    )]);
    const envelope = encrypt('Alpha')!;
    expect(await check('Alpha')).toEqual([]);
    expect(await check(envelope)).toEqual([]);
    expect(await check(envelope.slice(0, -1))).toEqual([{ disputeId: 'draft-1', kind: 'unreadable' }]);
  });

  it('does not refuse a letter over an unreadable name on an item that carries no answer', async () => {
    const { checkDraftHistoryAnswers } = await import('@/lib/disputes/draft-history-freshness');
    dbState.disputes = [combinedSent('d-comb-1', '2026-10-01')];
    const other = { id: 'item-9', kind: 'tradeline', creditorName: DECRYPTION_FAILED };
    expect(await checkDraftHistoryAnswers(makeReader() as never, [draftRow(JSON.stringify({ version: 1, items: [other] }))])).toEqual([]);

    const answered = JSON.parse(snapshotWithItemFacts({ earlierResult: { disputeId: 'd-comb-1', result: 'verified' } }));
    expect(await checkDraftHistoryAnswers(makeReader() as never, [draftRow(JSON.stringify({ ...answered, items: [...answered.items, other] }))])).toEqual([]);

    // Facts that apply to the whole letter apply to that item too.
    expect(await checkDraftHistoryAnswers(makeReader() as never, [draftRow(JSON.stringify({ items: [other], bureauTemplateFacts: { earlierResult: { disputeId: 'd-comb-1', result: 'verified' } } }))]))
      .toEqual([{ disputeId: 'draft-1', kind: 'unreadable' }]);
  });

  it('agrees on the latest of two disputes sent at the same moment, whatever order they are read in', async () => {
    const { checkDraftHistoryAnswers } = await import('@/lib/disputes/draft-history-freshness');
    const first = combinedSent('d-b', '2026-10-01', { createdAt: new Date('2026-09-28T00:00:00.000Z') });
    const second = combinedSent('d-a', '2026-10-01', { createdAt: new Date('2026-09-29T00:00:00.000Z') });
    for (const order of [[first, second], [second, first]]) {
      dbState.disputes = order;
      const check = (disputeId: string) => checkDraftHistoryAnswers(makeReader() as never, [draftRow(snapshotWithItemFacts({ earlierResult: { disputeId, result: 'verified' } }))]);
      expect(await check('d-a')).toEqual([]);
      expect(await check('d-b')).toHaveLength(1);
    }
  });

  it('excludes the draft itself and other drafts sent in the same action from newer history', async () => {
    const { checkDraftHistoryAnswers } = await import('@/lib/disputes/draft-history-freshness');
    const prior = combinedSent('d-comb-1', '2026-10-01');
    const selfSent = sentDispute({ id: 'draft-1', sentAt: new Date('2026-12-20T12:00:00.000Z') });
    const siblingSent = sentDispute({ id: 'draft-2', sentAt: new Date('2026-12-20T12:00:00.000Z') });
    dbState.disputes = [prior, selfSent, siblingSent];

    const issues = await checkDraftHistoryAnswers(makeReader() as never, [
      draftRow(snapshotWithItemFacts({ earlierResult: { disputeId: 'd-comb-1', result: 'verified' } }), { id: 'draft-1' }),
      draftRow(snapshotWithItemFacts({ earlierResult: { disputeId: 'd-comb-1', result: 'updated' } }), { id: 'draft-2' }),
    ]);
    expect(issues).toEqual([]);
  });

  it.each([
    ['bare string earlierResult', { earlierResult: 'verified' }],
    ['object earlierResult without disputeId', { earlierResult: { result: 'verified' } }],
    ['bare boolean differentItem', { differentItem: true }],
    ['empty differentItem disputeIds', { differentItem: { disputeIds: [] } }],
  ])('refuses older stored answers without ids (%s)', async (_label, facts) => {
    const { checkDraftHistoryAnswers } = await import('@/lib/disputes/draft-history-freshness');
    dbState.disputes = [combinedSent('d-comb-1', '2026-10-01')];
    const issues = await checkDraftHistoryAnswers(makeReader() as never, [
      draftRow(snapshotWithItemFacts(facts)),
    ]);
    expect(issues).toEqual([{ disputeId: 'draft-1', kind: 'stale' }]);
  });

  it('reports unreadable snapshot or undecryptable bureauTemplateFacts rather than treating as no answers', async () => {
    const { checkDraftHistoryAnswers } = await import('@/lib/disputes/draft-history-freshness');
    // Corrupt snapshot JSON
    expect(await checkDraftHistoryAnswers(makeReader() as never, [
      draftRow('{not valid json'),
    ])).toEqual([{ disputeId: 'draft-1', kind: 'unreadable' }]);

    // Undecryptable bureauTemplateFacts ciphertext
    decryptDisputeMock.mockReturnValue({ disputedFields: DECRYPTION_FAILED });
    expect(await checkDraftHistoryAnswers(makeReader() as never, [
      draftRow(JSON.stringify({
        version: 1,
        items: [{ id: 'item-1', kind: 'tradeline', bureauTemplateFacts: 'v3:key:badciphertext' }],
      })),
    ])).toEqual([{ disputeId: 'draft-1', kind: 'unreadable' }]);
  });
});
