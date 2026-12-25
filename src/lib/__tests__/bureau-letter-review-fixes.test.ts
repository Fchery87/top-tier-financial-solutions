/** Ticket 21 review: history across report imports, combined results, per-item reasons, masking and templates. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { creditAccounts, disputeOutcomes, disputes, evidencePackets, inquiryDisputes, negativeItems, personalInfoDisputes } from '@/db/schema';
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

  it('writes a first letter past an open possible match once staff say it is another item', async () => {
    reimported({ accountNumber: null, dateOpened: null });
    rows.set(disputes, [dispute({ sentAt: new Date('2026-12-10T12:00:00Z'), responseDeadline: new Date('2027-01-09T12:00:00Z') })]);
    const prepared = await prepare({ round: 1, staffFacts: { 'new-1': { differentItem: { disputeIds: ['d1'] } } } });
    expect(prepared.templates['new-1']).toBe('first_dispute');
    expect(prepared.warnings.join(' ')).not.toMatch(/may be about/);
  });

  it('never lets staff set aside a dispute that is certainly about the item', async () => {
    reimported();
    rows.set(disputes, [dispute({ sentAt: new Date('2026-12-10T12:00:00Z'), responseDeadline: new Date('2027-01-09T12:00:00Z') })]);
    await expect(prepare({ staffFacts: { 'new-1': { differentItem: { disputeIds: ['d1'] } } } })).rejects.toMatchObject({ code: 'BUREAU_TEMPLATE_REFUSED' });
  });

  it('treats accounts of one company opened years apart as different', async () => {
    reimported({ accountNumber: null, dateOpened: new Date('2020-01-01') });
    rows.set(disputes, [dispute({ sentAt: new Date('2026-12-10T12:00:00Z'), responseDeadline: new Date('2027-01-09T12:00:00Z') })]);
    const prepared = await prepare({ round: 1 });
    expect(prepared.facts['new-1'].possibleEarlier).toEqual([]);
  });

  it('remembers a method-of-verification request made under the old item id', async () => {
    reimported();
    rows.set(disputes, [dispute({ outcome: 'verified', letterContextSnapshot: JSON.stringify({ items: [{ id: 'old-1', kind: 'tradeline', creditorName: 'Alpha Collections', bureauTemplate: 'method_of_verification' }] }) })]);
    await expect(prepare()).rejects.toMatchObject({ missingFact: 'new facts' });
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

  const inquiry = (id: string, creditReportId: string, inquiryDate: string) => ({ id, clientId: 'client-1', creditReportId, creditorName: 'Alpha Lending', inquiryDate: new Date(inquiryDate), inquiryType: 'hard' });
  const forInquiry = (list: unknown[]) => {
    rows.set(inquiryDisputes, list);
    rows.set(disputes, [dispute({ negativeItemId: null, itemKind: 'inquiry', itemId: 'old-inquiry', creditorName: 'Alpha Lending' })]);
    return prepare({ items: [{ id: 'new-inquiry', kind: 'inquiry', label: 'Alpha Lending', name: 'Alpha Lending', itemType: 'inquiry' }] });
  };
  it('recognises the same company and date on a newer report', async () => {
    expect((await forInquiry([inquiry('old-inquiry', 'r1', '2026-05-01'), inquiry('new-inquiry', 'r2', '2026-05-01')])).templates['new-inquiry']).toBe('missed_deadline');
  });
  it.each([
    ['another date', 'r2', '2026-06-01'],
    ['another entry of the same report', 'r1', '2026-05-01'],
  ])('treats %s as a different inquiry', async (_name, report, date) => {
    const prepared = await forInquiry([inquiry('old-inquiry', 'r1', '2026-05-01'), inquiry('new-inquiry', report, date)]);
    expect(prepared.facts['new-inquiry']).toMatchObject({ earlier: [], possibleEarlier: [] });
  });
  it('is unsure when the newer report lists two alike', async () => {
    const prepared = await forInquiry([inquiry('old-inquiry', 'r1', '2026-05-01'), inquiry('new-inquiry', 'r2', '2026-05-01'), inquiry('twin', 'r2', '2026-05-01')]);
    expect(prepared.facts['new-inquiry'].earlier).toEqual([]);
    expect(prepared.facts['new-inquiry'].possibleEarlier).toHaveLength(1);
  });
});

describe('personal information imported again', () => {
  const info = (id: string, creditReportId: string, value: string) => ({ id, clientId: 'client-1', creditReportId, bureau: 'experian', type: 'address', value });
  const forInfo = (list: unknown[]) => {
    rows.set(personalInfoDisputes, list);
    rows.set(disputes, [dispute({ negativeItemId: null, itemKind: 'personal_info', itemId: 'old-info', sentAt: new Date('2026-12-10T12:00:00Z'), responseDeadline: new Date('2027-01-09T12:00:00Z') })]);
    return prepare({ round: 1, items: [{ id: 'new-info', kind: 'personal_info', label: 'Address', name: 'Personal Information', itemType: 'personal_info_address' }] });
  };
  it('does not let an open dispute of one address block another', async () => {
    const prepared = await forInfo([info('old-info', 'r1', '1 Old Rd'), info('new-info', 'r2', '9 Other St')]);
    expect(prepared.templates['new-info']).toBe('first_dispute');
    expect(prepared.warnings.join(' ')).not.toMatch(/may be about/);
  });
  it('recognises the same address', async () => {
    await expect(forInfo([info('old-info', 'r1', '1 Old Rd'), info('new-info', 'r2', '1 OLD RD.')])).rejects.toMatchObject({ missingFact: 'passed deadline' });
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

  it('writes the follow-up once staff give this item its own result', async () => {
    rows.set(disputes, [combined({ outcome: 'updated', responseReceivedAt: new Date('2026-10-20') })]);
    expect((await prepare({ staffFacts: { 'new-1': { earlierResult: { disputeId: 'd1', result: 'verified' } } } })).templates['new-1']).toBe('method_of_verification');
    expect((await prepare({ staffFacts: { 'new-1': { earlierResult: { disputeId: 'd1', result: 'frivolous' }, frivolousReason: 'Too vague' } } })).templates['new-1']).toBe('frivolous_reply');
  });

  it('refuses a staff earlierResult when the latest dispute is not a combined result', async () => {
    rows.set(disputes, [dispute({ negativeItemId: 'new-1', itemId: 'new-1', outcome: 'deleted' })]);
    await expect(prepare({ staffFacts: { 'new-1': { earlierResult: { disputeId: 'd1', result: 'verified' } } } })).rejects.toMatchObject({
      code: 'BUREAU_TEMPLATE_REFUSED',
      missingFact: 'response result',
    });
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
    ['4111.1111.1111.1111', 'ending in 1111'],
    ['4111/1111/1111/1111', 'ending in 1111'],
    ['4111,1111,1111,1111', 'ending in 1111'],
    ['12 34 56 78 90 12', 'ending in 9012'],
    ['3782 822463 10005', 'ending in 0005'],
    ['123.45.6789', 'ending in 6789'],
    ['credit 123456789', 'credit ending in 6789'],
    ['balance 4111111111111111', 'balance ending in 1111'],
    ['$4111111111111111', 'ending in 1111'],
    ['4111\t1111\t1111\t1111', 'ending in 1111'],
    ['4111\u00a01111\u00a01111\u00a01111', 'ending in 1111'],
    ['4111\u20131111\u20131111\u20131111', 'ending in 1111'],
    ['4111 - 1111 - 1111 - 1111', 'ending in 1111'],
    ['4111_1111_1111_1111', 'ending in 1111'],
    ['account 123456 7890', 'account ending in 7890'],
    ['123456789 1234', 'ending in 1234'],
    ['SSN 123 45 6789', 'SSN ending in 6789'],
    ['1234-5678', 'ending in 5678'],
    ['4111 1111 1111 1111 2024-01-05', 'ending in 1111 2024-01-05'],
    ['SSN 123-45-6789/DOB 1980', 'SSN ending in 6789/DOB 1980'],
    ['123-45-6789/x', 'ending in 6789/x'],
    ['123 45 6789.00', 'ending in 6789.00'],
    ['$123-45-6789', '$ending in 6789'],
    ['4111 1111 1111 1111/2', 'ending in 1111/2'],
    ['4111, 1111, 1111, 1111', 'ending in 1111'],
    ['4111 1111 2024-01-05 1111 1111', 'ending in 1111 2024-01-05'],
    ['4111 1111 1111 1111.00', 'ending in 1111.00'],
    ['1234 5678 9012 01/02/2024', 'ending in 9012 01/02/2024'],
  ])('masks %s', async (text, expected) => {
    const { maskLongNumbers } = await import('@/lib/bureau-letter-templates');
    expect(maskLongNumbers(text)).toBe(expected);
  });

  it.each(['1250000 dollars', 'The balance is 1250000', 'Amount: 1,250,000', '$1250000', '2024-01-05', '30 60 90 120', '30 60 90 120 150 180', '05/01/2026', '01.05.2026', '1234.56 and 78.90', 'Metro2 format', '2020 2021 2022', '2019\u20132023', 'March 13 2024 500', '12 24 2026', '30-60-90-120', 'balance 500 2024-01-05', 'opened 2019-03-04 2020-05-06', 'line 1234\n567890', '2023-12 2023-11', '12-2023 11-2023', '1500 01-05-24 1600', '1500 01-05-24 1600 02-05-24 1700', '4500, 1200, 3400, 2100', '1500 1600 1,200', '1200 1300 2024-01-05 1400', 'balances: 3000, 3100, 3200, 3300'])('leaves %s alone', async (text) => {
    const { maskLongNumbers } = await import('@/lib/bureau-letter-templates');
    expect(maskLongNumbers(text)).toBe(text);
  });

  it('leaves a bare value of a money field alone', async () => {
    const { maskLongNumbers } = await import('@/lib/bureau-letter-templates');
    expect(maskLongNumbers('1250000', 'balance')).toBe('1250000');
    expect(maskLongNumbers('1000 1200 2024-01-05 1400 1600', 'balance')).toBe('1000 1200 2024-01-05 1400 1600');
    expect(maskLongNumbers('4111, 1111, 1111, 1111', 'balance')).toBe('4111, 1111, 1111, 1111');
    expect(maskLongNumbers('1250000', 'account number')).toBe('ending in 0000');
    expect(maskLongNumbers('4111111111111111', 'balance')).toBe('ending in 1111');
    expect(maskLongNumbers('123456789', 'payment status')).toBe('ending in 6789');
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

  it('stays new when only the CFPB was sent it', async () => {
    rows.set(evidencePackets, [packet]);
    rows.set(disputes, [
      dispute({ escalationPath: 'cfpb', evidenceDocumentIds: JSON.stringify(['doc-1']) }),
      dispute({ escalationPath: null, policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }), evidenceDocumentIds: JSON.stringify(['doc-1']) }),
    ]);
    expect((await facts()).map(fact => fact.evidencePacketId)).toEqual(['p1']);
  });

  it('is used once a letter enclosing it was sent to this bureau', async () => {
    rows.set(evidencePackets, [packet]);
    rows.set(disputes, [dispute({ evidenceDocumentIds: JSON.stringify(['doc-1', 'doc-9']) })]);
    expect(await facts()).toEqual([]);
  });
});

describe('saving a frivolous reply again', () => {
  it('reads the quoted words from the stored facts, and excuses only those', async () => {
    const { buildLetterContextSnapshot } = await import('@/lib/dispute-draft-generator');
    const { buildLetterLintContextForDispute } = await import('@/lib/letter-lint-context');
    const { lintGeneratedLetter } = await import('@/lib/letter-lint');
    const reason = 'It appears to be sent on behalf of the consumer by a third party.';
    const context = buildLetterLintContextForDispute({
      reasonCodes: ['verification_required'],
      letterContextSnapshot: buildLetterContextSnapshot({ reasonCodes: ['verification_required'], items: [{ id: 'new-1', kind: 'tradeline', creditorName: 'Alpha Collections', staffFacts: { frivolousReason: reason } }] }),
    });
    const voice = (text: string) => lintGeneratedLetter(text, context).findings.filter(finding => finding.code === 'company_voice');
    expect(voice('You gave this reason: "It appears to be sent on behalf of the consumer by a third party".')).toEqual([]);
    expect(voice('I write on behalf of the consumer.')).toHaveLength(1);
  });

  it('still parses old stored facts without dispute ids and new stored facts with ids', async () => {
    const { buildLetterContextSnapshot } = await import('@/lib/dispute-draft-generator');
    const { buildLetterLintContextForDispute } = await import('@/lib/letter-lint-context');
    const { encryptDisputeData } = await import('@/lib/db-encryption');
    const oldFacts = encryptDisputeData({ disputedFields: JSON.stringify({ earlierResult: 'verified', differentItem: true, frivolousReason: 'Old bureau reason.' }) }).disputedFields;
    const oldSnapshot = JSON.stringify({
      version: 1,
      reasonCodes: ['verification_required'],
      items: [{ id: 'new-1', kind: 'tradeline', creditorName: 'Alpha Collections', bureauTemplateFacts: oldFacts }],
    });
    const oldContext = buildLetterLintContextForDispute({ reasonCodes: ['verification_required'], letterContextSnapshot: oldSnapshot });
    expect(oldContext.quoted).toEqual(['Old bureau reason']);

    const newSnapshot = buildLetterContextSnapshot({
      reasonCodes: ['verification_required'],
      items: [{
        id: 'new-1',
        kind: 'tradeline',
        creditorName: 'Alpha Collections',
        staffFacts: {
          earlierResult: { disputeId: 'd1', result: 'frivolous' },
          differentItem: { disputeIds: ['u1'] },
          frivolousReason: 'New bureau reason.',
        },
      }],
    });
    const newContext = buildLetterLintContextForDispute({ reasonCodes: ['verification_required'], letterContextSnapshot: newSnapshot });
    expect(newContext.quoted).toEqual(['New bureau reason']);
  });
});
