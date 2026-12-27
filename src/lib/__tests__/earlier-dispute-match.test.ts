import { describe, expect, it } from 'vitest';
import { matchAccount, matchNamedItem, type ClientAccounts, type NamedRow } from '@/lib/disputes/earlier-dispute-match';
import { chooseBureauLetterTemplate, type BureauLetterFacts, type EarlierBureauDispute } from '@/lib/bureau-letter-templates';

const address = (id: string, value: string, extra: Partial<NamedRow> = {}): NamedRow =>
  ({ id, kind: 'personal_info', creditReportId: `report-${id}`, bureau: 'experian', type: 'current_address', value, ...extra });
const matchAddress = (before: NamedRow, after: NamedRow, others: NamedRow[] = []) =>
  matchNamedItem([{ id: before.id, kind: 'personal_info', itemType: before.type ?? '' }], { id: after.id, kind: 'personal_info', itemType: after.type ?? '' }, [before, after, ...others]).level;

describe('matching a personal-information entry to an earlier dispute', () => {
  const old = address('a', '100 Main Street, Albany, NY 12207');
  it.each([
    ['the same address', '100 Main Street, Albany, NY 12207', 'certain'],
    ['a shortened street and a longer ZIP', '100 Main St, Albany, NY 12207-1234', 'uncertain'],
    ['no ZIP on one of them', '100 Main St, Albany', 'uncertain'],
    ['another ZIP', '100 Main St, Dallas, TX 75201', null],
    ['another house', '200 Main Street, Albany, NY 12207', null],
  ])('%s', (_name, value, level) => {
    expect(matchAddress(old, address('b', value))).toBe(level);
  });

  it('warns when the same value changed type between reports', () => {
    expect(matchAddress(old, address('b', old.value!, { type: 'previous_address' }))).toBe('uncertain');
    expect(matchAddress(address('a', 'Acme Inc', { type: 'employer' }), address('b', 'Jane Roe', { type: 'name' }))).toBeNull();
  });

  it('does not count another bureau copy of the entry as a second one', () => {
    const now = address('b', old.value!);
    const copy = (bureau: string) => address('c', old.value!, { creditReportId: now.creditReportId, bureau });
    expect(matchAddress(old, now, [copy('equifax')])).toBe('certain');
    expect(matchAddress(old, now, [copy('experian')])).toBe('uncertain');
  });
});

describe('two items of one report', () => {
  const item = (id: string, creditorName: string, creditAccountId: string | null) =>
    ({ id, creditorName, creditAccountId, creditReportId: 'r1', originalCreditor: null, amount: null }) as unknown as ClientAccounts['items'][number];
  const account = (id: string) => ({ id, creditReportId: 'r1', bureau: 'experian', creditorName: 'Midland', tradelineKey: null }) as unknown as ClientAccounts['accounts'][number];
  const level = (a: ReturnType<typeof item>, b: ReturnType<typeof item>) =>
    matchAccount([{ id: a.id, kind: 'tradeline' }], b.id, 'experian', { items: [a, b], accounts: [account('x'), account('y')] }).level;

  it('are different when each has its own account, and uncertain when one has none', () => {
    expect(level(item('a', 'Midland', 'x'), item('b', 'Midland', 'y'))).toBeNull();
    expect(level(item('a', 'Midland', 'x'), item('b', 'Midland', null))).toBe('uncertain');
    expect(level(item('a', 'Capital One', null), item('b', 'Midland', null))).toBeNull();
  });
});

describe('an account number that cannot be read', () => {
  const opened = new Date('2021-03-15T00:00:00Z');
  const unreadable = `v3:lost-key:${'0'.repeat(32)}:${'0'.repeat(32)}:${'ab'.repeat(8)}`;
  const level = (before: string | null, after: string | null) => matchAccount([{ id: 'a', kind: 'tradeline' }], 'b', 'experian', {
    items: ['a', 'b'].map(id => ({ id, creditorName: 'Midland', creditAccountId: `acct-${id}`, creditReportId: `r-${id}`, originalCreditor: null, amount: 50000 })) as unknown as ClientAccounts['items'],
    accounts: [['a', before], ['b', after]].map(([id, accountNumber]) => ({ id: `acct-${id}`, creditReportId: `r-${id}`, bureau: 'experian', creditorName: 'Midland', originalCreditor: null, accountNumber, dateOpened: opened, balance: 50000, tradelineKey: null })) as unknown as ClientAccounts['accounts'],
  }).level;

  it('makes the match uncertain, so staff are asked instead of the letter claiming an earlier dispute', () => {
    expect(level('XXXX4444', 'XXXX4444')).toBe('certain');
    expect(level(unreadable, 'XXXX4444')).toBe('uncertain');
    expect(level('XXXX4444', unreadable)).toBe('uncertain');
    expect(level('[decryption-failed]', 'XXXX4444')).toBe('uncertain');
  });

  it('keeps a match possible that only its digits would have shown', () => {
    const sold = (before: string | null, after: string | null, prior: object = {}) => matchAccount([{ id: 'a', kind: 'tradeline', ...prior }], 'b', 'experian', {
      items: [['a', 'First Bank'], ['b', 'Midland']].filter(([id]) => id === 'b' || !('creditorName' in prior || 'accountNumberUnreadable' in prior)).map(([id, creditorName]) => ({ id, creditorName, creditAccountId: `acct-${id}`, creditReportId: `r-${id}`, originalCreditor: null, amount: null })) as unknown as ClientAccounts['items'],
      accounts: [['a', 'First Bank', before], ['b', 'Midland', after]].map(([id, creditorName, accountNumber]) => ({ id: `acct-${id}`, creditReportId: `r-${id}`, bureau: 'experian', creditorName, originalCreditor: null, accountNumber, dateOpened: null, balance: null, tradelineKey: null })) as unknown as ClientAccounts['accounts'],
    }).level;
    expect(sold('XXXX4444', 'XXXX4444')).toBe('uncertain');
    expect(sold(unreadable, 'XXXX4444')).toBe('uncertain');
    expect(sold('XXXX4444', unreadable)).toBe('uncertain');
    expect(sold(unreadable, unreadable)).toBe('uncertain');
    // The other report shows no number at all, so no digits could agree.
    expect(sold(unreadable, null)).toBeNull();
    expect(sold(null, unreadable)).toBeNull();
    // Only the dispute's own record is left.
    expect(sold(null, 'XXXX4444', { creditorName: 'First Bank', accountNumberUnreadable: true })).toBe('uncertain');
    expect(sold(null, 'XXXX4444', { accountNumberUnreadable: true })).toBe('uncertain');
    expect(sold(null, 'XXXX4444', { creditorName: 'First Bank' })).toBeNull();
  });

  it('on a competing account never makes the match more certain', () => {
    const withRival = (rival: string | null, rivalOpened = opened) => {
      const row = (id: string, report: string, accountNumber: string | null, dateOpened = opened) => ({
        item: { id, creditorName: 'Midland', creditAccountId: `acct-${id}`, creditReportId: report, originalCreditor: null, amount: 50000 },
        account: { id: `acct-${id}`, creditReportId: report, bureau: 'experian', creditorName: 'Midland', originalCreditor: null, accountNumber, dateOpened, balance: 50000, tradelineKey: null },
      });
      const rows = [row('a', 'r-a', 'XXXX4444'), row('b', 'r-b', 'XXXX4444'), row('c', 'r-b', rival, rivalOpened)];
      return matchAccount([{ id: 'a', kind: 'tradeline' }], 'b', 'experian', {
        items: rows.map(entry => entry.item) as unknown as ClientAccounts['items'], accounts: rows.map(entry => entry.account) as unknown as ClientAccounts['accounts'],
      }).level;
    };
    expect(withRival('XXXX9999')).toBe('certain');
    expect(withRival('XXXX4444')).toBe('uncertain');
    expect(withRival(unreadable)).toBe('uncertain');
    expect(withRival(unreadable, new Date('2015-01-01T00:00:00Z'))).toBe('uncertain');
  });
});

describe('a refusal over possible earlier disputes', () => {
  const dispute = (date: string, outcome: EarlierBureauDispute['outcome']): EarlierBureauDispute => ({ date, outcome, deadline: null, trackingNumber: null, methodOfVerification: false });
  const choose = (facts: Partial<BureauLetterFacts>) => {
    const choice = chooseBureauLetterTemplate({ today: '2026-12-24', earlier: [], newFacts: [], staff: {}, findings: [], ...facts } as BureauLetterFacts, 'Midland');
    return 'message' in choice ? choice.message : '';
  };
  it('names every dispute the one tick would clear', () => {
    const message = choose({ possibleEarlier: [dispute('2026-01-05', 'verified'), dispute('2026-03-06', 'unanswered')] });
    expect(message).toContain('1/5/2026');
    expect(message).toContain('3/6/2026');
    expect(message).toMatch(/every one of them is about a different item/);
    expect(choose({ earlier: [{ ...dispute('2026-01-01', 'no_response'), deadline: '2026-02-01' }], possibleEarlier: [dispute('2026-01-05', 'verified'), dispute('2026-03-06', 'updated')] }))
      .toMatch(/1\/5\/2026.*3\/6\/2026.*every one of them/);
  });
});
