/** Ticket 21 review: history across report imports, combined results, per-item reasons, masking and templates. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { creditAccounts, disputeOutcomes, disputes, evidencePackets, negativeItems } from '@/db/schema';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const rows = vi.hoisted(() => new Map<unknown, unknown[]>());
const itemsMock = vi.hoisted(() => vi.fn());
const draftMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: { select: () => ({ from: (table: unknown) => queryChain(rows.get(table) ?? []) }) } }));
vi.mock('@/lib/report-view/effective-items', () => ({ loadEffectiveNegativeItems: itemsMock }));
vi.mock('@/lib/client-documents/evidence', () => ({ loadEvidenceDocuments: vi.fn(async () => []) }));
vi.mock('@/lib/letter-findings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-findings')>()),
  collectItemFindings: async () => [],
}));
vi.mock('@/lib/settings-service', () => ({ getLLMConfig: async () => ({ provider: 'custom', model: 'm', apiKey: 'test-key', maxTokens: 1000 }) }));
vi.mock('@/lib/letter-rendering/provider-adapter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-rendering/provider-adapter')>()),
  generateLetterDraft: draftMock,
}));

const NOW = new Date('2026-12-23T17:00:00.000Z');
const consumer = { fullName: 'Jane Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207' };

const dispute = (extra: Record<string, unknown> = {}) => ({
  id: 'd1', clientId: 'client-1', bureau: 'experian', negativeItemId: 'old-1', itemKind: 'tradeline', itemId: 'old-1',
  disputeType: 'standard', methodology: 'factual', escalationPath: 'bureau', policyDecision: null, letterContextSnapshot: null,
  sentAt: new Date('2026-10-01T12:00:00.000Z'), responseDeadline: new Date('2026-10-31T12:00:00.000Z'), responseReceivedAt: null,
  outcome: null, trackingNumber: null, citedFindings: null, creditorName: null, accountNumber: null, evidenceDocumentIds: null, ...extra,
});
const item = (id: string, report: string, account: string, extra: Record<string, unknown> = {}) => ({
  id, clientId: 'client-1', creditReportId: report, creditAccountId: account, creditorName: 'Alpha Collections', originalCreditor: null, amount: 50000, ...extra,
});
const account = (id: string, report: string, extra: Record<string, unknown> = {}) => ({
  id, clientId: 'client-1', creditReportId: report, bureau: 'experian', creditorName: 'Alpha Collections', originalCreditor: null,
  accountNumber: 'XXXX4321', tradelineKey: null, dateOpened: new Date('2024-03-10'), balance: 50000, ...extra,
});
const reimported = (next: Record<string, unknown> = {}) => {
  rows.set(negativeItems, [item('old-1', 'r1', 'a1'), item('new-1', 'r2', 'a2', next)]);
  rows.set(creditAccounts, [account('a1', 'r1'), account('a2', 'r2', next)]);
};
const prepare = async (extra: Record<string, unknown> = {}) => {
  const { prepareBureauLetter } = await import('@/lib/disputes/bureau-letter-facts');
  return prepareBureauLetter({ clientId: 'client-1', bureau: 'experian', items: [{ id: 'new-1', kind: 'tradeline', label: 'Alpha Collections' }], reasonCodes: [], round: 2, now: NOW, ...extra });
};

beforeEach(() => {
  vi.clearAllMocks();
  rows.clear();
  itemsMock.mockResolvedValue([]);
  draftMock.mockRejectedValue(new Error('no provider in tests'));
});

describe('earlier disputes after a new report import', () => {
  it('finds the round 1 dispute of the same account under its old item id', async () => {
    reimported();
    rows.set(disputes, [dispute()]);
    const prepared = await prepare();
    expect(prepared.templates['new-1']).toBe('missed_deadline');
    expect(prepared.facts['new-1'].earlier.map(entry => entry.date)).toEqual(['2026-10-01']);
  });

  it('matches from the stored letter snapshot when the old item is gone', async () => {
    rows.set(negativeItems, [item('new-1', 'r2', 'a2')]);
    rows.set(creditAccounts, [account('a2', 'r2')]);
    rows.set(disputes, [dispute({ negativeItemId: null, itemId: null, letterContextSnapshot: JSON.stringify({ items: [{ id: 'old-1', kind: 'tradeline', creditorName: 'Alpha Collections', accountNumber: '****4321' }] }) })]);
    expect((await prepare()).templates['new-1']).toBe('missed_deadline');
  });

  it('warns, and claims nothing, when the earlier dispute may be another account', async () => {
    reimported({ accountNumber: null, dateOpened: null });
    rows.set(disputes, [dispute()]);
    const prepared = await prepare();
    expect(prepared.facts['new-1'].earlier).toEqual([]);
    expect(prepared.templates['new-1']).toBe('first_dispute');
    expect(prepared.warnings.join(' ')).toMatch(/may be about/i);
  });

  it('refuses when a possibly matching dispute still has an open deadline', async () => {
    reimported({ accountNumber: null, dateOpened: null });
    rows.set(disputes, [dispute({ sentAt: new Date('2026-12-10T12:00:00Z'), responseDeadline: new Date('2027-01-09T12:00:00Z') })]);
    await expect(prepare()).rejects.toMatchObject({ code: 'BUREAU_TEMPLATE_REFUSED', missingFact: 'passed deadline' });
  });

  it('leaves another account alone and warns that round 2 has no history', async () => {
    reimported({ accountNumber: 'XXXX9999' });
    rows.set(disputes, [dispute()]);
    const prepared = await prepare();
    expect(prepared.facts['new-1'].earlier).toEqual([]);
    expect(prepared.warnings.join(' ')).toMatch(/round 2/i);
  });
});

describe('an inquiry imported again', () => {
  it('warns about an earlier dispute of an inquiry with the same name, and states nothing from it', async () => {
    rows.set(disputes, [dispute({ negativeItemId: null, itemKind: 'inquiry', itemId: 'old-inquiry', letterContextSnapshot: JSON.stringify({ items: [{ id: 'old-inquiry', kind: 'inquiry', creditorName: 'Alpha Lending', itemType: 'inquiry' }] }) })]);
    const prepared = await prepare({ items: [{ id: 'new-inquiry', kind: 'inquiry', label: 'Alpha Lending', name: 'Alpha Lending', itemType: 'inquiry' }] });
    expect(prepared.facts['new-inquiry'].earlier).toEqual([]);
    expect(prepared.warnings.join(' ')).toMatch(/may be about Alpha Lending/);
  });
});

describe('a combined earlier dispute', () => {
  const combined = (extra: Record<string, unknown>) => dispute({
    negativeItemId: null, itemId: null,
    letterContextSnapshot: JSON.stringify({ items: [{ id: 'new-1', kind: 'tradeline' }, { id: 'item-2', kind: 'tradeline' }] }),
    ...extra,
  });

  it.each(['verified', 'deleted', 'updated', 'frivolous'])('refuses to state one recorded %s result about an item', async (outcome) => {
    rows.set(disputes, [combined({ outcome, responseReceivedAt: new Date('2026-10-20') })]);
    await expect(prepare({ staffFacts: { 'new-1': { frivolousReason: 'Too vague' } } })).rejects.toMatchObject({ missingFact: 'response result', message: expect.stringMatching(/several items|not recorded per item/i) });
  });

  it('applies a missed deadline to every item', async () => {
    rows.set(disputes, [combined({ outcome: 'no_response' })]);
    rows.set(disputeOutcomes, []);
    expect((await prepare()).templates['new-1']).toBe('missed_deadline');
  });
});

describe('the obsolete letter', () => {
  it('states no end date when only the last-activity date is known', async () => {
    itemsMock.mockResolvedValue([{ id: 'new-1', clientId: 'client-1', itemType: 'collection', dateOfLastActivity: new Date('2015-01-01') }]);
    const prepared = await prepare({ round: 1 });
    expect(prepared.templates['new-1']).toBe('obsolete_item');
    const { buildBureauLetterBody } = await import('@/lib/bureau-letter-templates');
    const body = buildBureauLetterBody({ clientName: 'Jane Client', bureau: 'experian', reasonCodes: [], items: [{ creditorName: 'Alpha', itemType: 'collection', facts: prepared.facts['new-1'] }] });
    expect(body).toMatch(/reporting period for this account has ended/i);
    expect(body).not.toMatch(/ended on|2022|2021/);
  });
});

describe('a combined letter prints each reason with its own item', () => {
  it('keeps three accounts with different reasons apart', async () => {
    const { buildBureauLetterBody } = await import('@/lib/bureau-letter-templates');
    const { REASON_CODE_DESCRIPTIONS } = await import('@/lib/letter-rendering/letter-prompt-data');
    const facts = { today: '2026-12-23', earlier: [], newFacts: [], staff: {}, findings: [] };
    const codes = ['wrong_balance', 'wrong_dates', 'obsolete', 'verification_required'].filter(code => code in REASON_CODE_DESCRIPTIONS && code !== 'obsolete');
    const usable = codes.length >= 3 ? codes : Object.keys(REASON_CODE_DESCRIPTIONS).filter(code => !['previously_disputed', 'no_response', 'obsolete'].includes(code)).slice(0, 3);
    const [a, b, c] = usable;
    const body = buildBureauLetterBody({
      clientName: 'Jane Client', bureau: 'experian', reasonCodes: [a, b, c],
      items: [['Alpha', a], ['Bravo', b], ['Charlie', c]].map(([creditorName, code]) => ({ creditorName, itemType: 'collection', reasonCodes: [code], facts })),
    });
    const sections = body.split(/(?=^Account: )/m);
    expect(sections).toHaveLength(4);
    [a, b, c].forEach((code, index) => {
      expect(sections[index + 1]).toContain(REASON_CODE_DESCRIPTIONS[code]);
      expect(body.split(REASON_CODE_DESCRIPTIONS[code])).toHaveLength(2);
    });
  });
});

describe('masking', () => {
  it.each([
    ['1234-56-789012', 'ending in 9012'],
    ['4111-11-11-1111', 'ending in 1111'],
    ['AB12CD345678', 'ending in 5678'],
    ['4111 1111 1111 1111', 'ending in 1111'],
    ['SSN 123-45-6789', 'SSN ending in 6789'],
    ['account 123456789', 'account ending in 6789'],
  ])('masks %s', async (text, expected) => {
    const { maskLongNumbers } = await import('@/lib/bureau-letter-templates');
    expect(maskLongNumbers(text)).toBe(expected);
  });

  it.each(['1250000 dollars', 'The balance is 1250000', 'Amount: 1,250,000', '$1250000', '2024-01-05', '30 60 90 120', 'Metro2 format'])('leaves %s alone', async (text) => {
    const { maskLongNumbers } = await import('@/lib/bureau-letter-templates');
    expect(maskLongNumbers(text)).toBe(text);
  });

  it('leaves a bare value of a money field alone', async () => {
    const { maskLongNumbers } = await import('@/lib/bureau-letter-templates');
    expect(maskLongNumbers('1250000', 'balance')).toBe('1250000');
    expect(maskLongNumbers('1250000', 'account number')).toBe('ending in 0000');
  });
});

const itemData = (facts: Record<string, unknown>) => ({
  creditorName: 'Alpha Collections', itemType: 'collection', accountNumber: '123454321', bureau: 'experian', kind: 'tradeline' as const,
  bureauFacts: { today: '2026-12-23', earlier: [], newFacts: [], staff: {}, findings: [], ...facts },
});
const earlier = { date: '2026-10-01', outcome: 'unanswered' as const, deadline: '2026-10-31', trackingNumber: null, methodOfVerification: false };
const params = (extra: Record<string, unknown> = {}) => ({
  disputeType: 'demand_deletion', round: 2, targetRecipient: 'bureau' as const, clientData: consumer, reasonCodes: ['verification_required'],
  itemData: itemData({ earlier: [earlier] }), ...extra,
});

describe('AI mode', () => {
  it('writes a follow-up letter from the template and calls no provider', async () => {
    const { generateUniqueDisputeLetter } = await import('@/lib/ai-letter-generator');
    const result = await generateUniqueDisputeLetter(params());
    expect(result.source).toBe('template');
    expect(result.letter).toContain('The response deadline was');
    expect(draftMock).not.toHaveBeenCalled();
  });

  it('does the same for a combined letter with one follow-up item', async () => {
    const { generateMultiItemDisputeLetter } = await import('@/lib/ai-letter-generator');
    const result = await generateMultiItemDisputeLetter({ ...params(), bureau: 'experian', items: [itemData({}), itemData({ earlier: [earlier] })] });
    expect(result.source).toBe('template');
    expect(draftMock).not.toHaveBeenCalled();
  });

  it('keeps the AI draft for a first dispute', async () => {
    const { generateUniqueDisputeLetter } = await import('@/lib/ai-letter-generator');
    await generateUniqueDisputeLetter(params({ disputeType: 'standard', round: 1, itemData: itemData({}) }));
    expect(draftMock).toHaveBeenCalled();
  });

  it('allows the bureau\'s own quoted words in a frivolous reply, and nothing else in company voice', async () => {
    const { generateUniqueDisputeLetter } = await import('@/lib/ai-letter-generator');
    const reason = 'It appears to be sent on behalf of the consumer by a third party';
    const facts = { earlier: [{ ...earlier, outcome: 'frivolous' }], staff: { frivolousReason: reason } };
    const result = await generateUniqueDisputeLetter(params({ itemData: itemData(facts) }));
    expect(result.letter).toContain(`"${reason}"`);
    await expect(generateUniqueDisputeLetter(params({ itemData: itemData(facts), customReason: 'I write on behalf of the consumer.' })))
      .rejects.toMatchObject({ code: 'LETTER_LINT_BLOCKED' });
  });

  it('masks an account number typed in a staff note', async () => {
    const { generateUniqueDisputeLetter } = await import('@/lib/ai-letter-generator');
    const result = await generateUniqueDisputeLetter(params({ customReason: 'Old file 9988776655 is wrong.' }));
    expect(result.letter).not.toContain('9988776655');
  });

  it('writes a complaint to the CFPB from recorded facts only', async () => {
    const { generateUniqueDisputeLetter } = await import('@/lib/ai-letter-generator');
    const result = await generateUniqueDisputeLetter(params({
      targetRecipient: 'cfpb', disputeType: 'fcra_violation_notice', round: 3, reasonCodes: ['no_response', 'fcra_non_compliance'],
      itemData: itemData({ earlier: [earlier, { ...earlier, date: '2026-11-02', outcome: 'verified', deadline: null }] }),
    }));
    expect(draftMock).not.toHaveBeenCalled();
    expect(result.source).toBe('template');
    expect(result.letter).toContain('Consumer Financial Protection Bureau');
    expect(result.letter).toContain('10/1/2026');
    expect(result.letter).toContain('verified');
    expect(result.letter).not.toMatch(/reinvestigation that considers|did not include|information above|your earlier|please (?:conduct|investigate)/i);
  });
});

describe('client evidence', () => {
  const packet = { id: 'p1', claimType: 'payment_record', documentIds: JSON.stringify(['doc-1']) };
  const facts = async () => (await import('@/lib/new-facts')).loadNewFacts({ clientId: 'client-1', negativeItemId: 'new-1', bureau: 'experian', cited: new Set() });

  it('stays new while the letter that carries it is only a draft, or went to another bureau', async () => {
    rows.set(evidencePackets, [packet]);
    rows.set(disputes, [dispute({ sentAt: null, evidenceDocumentIds: JSON.stringify(['doc-1']) }), dispute({ bureau: 'equifax', evidenceDocumentIds: JSON.stringify(['doc-1']) })]);
    expect((await facts()).map(fact => fact.evidencePacketId)).toEqual(['p1']);
  });

  it('is used once a letter enclosing it was sent to this bureau', async () => {
    rows.set(evidencePackets, [packet]);
    rows.set(disputes, [dispute({ evidenceDocumentIds: JSON.stringify(['doc-1', 'doc-9']) })]);
    expect(await facts()).toEqual([]);
  });
});
