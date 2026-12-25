import { describe, expect, it } from 'vitest';
import {
  MATCH_THRESHOLDS,
  classifyDeletion,
  compareMaskedDigits,
  duplicateChargeMessage,
  findPossibleDuplicateCharges,
  sameCreditorName,
  scoreCandidate,
  tradelineIdentity,
  type DuplicateChargeCandidate,
  type MatchRow,
} from '@/lib/deletion-matching';

const base: MatchRow = {
  id: 'old-1', bureau: 'experian', creditorName: 'MIDLAND CREDIT MGMT', originalCreditor: 'CAPITAL ONE',
  accountNumber: '517805XXXXXX1234', accountType: 'collection', accountStatus: 'collection',
  dateOpened: new Date('2021-03-15'), balance: 120000, isNegative: true,
};
const row = (overrides: Partial<MatchRow>): MatchRow => ({ ...base, id: 'new-1', ...overrides });

describe('compareMaskedDigits', () => {
  it('compares only positions both masks reveal, aligned from the right', () => {
    expect(compareMaskedDigits('****1234', 'XXXXXXXX1234')).toBe('agree');
    expect(compareMaskedDigits('****1234', '****9234')).toBe('disagree');
  });
  it('is unavailable when no revealed position overlaps', () => {
    expect(compareMaskedDigits('517805XXXXXX', '******1234')).toBe('unavailable');
    expect(compareMaskedDigits(null, '1234')).toBe('unavailable');
  });
  it('needs at least 4 overlapping digits to agree', () => {
    expect(compareMaskedDigits('**34', '**34')).toBe('unavailable');
  });
});

describe('classifyDeletion', () => {
  it('is gone when nothing on the new report resembles the item', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ creditorName: 'CHASE', accountNumber: '****9999', dateOpened: new Date('2015-01-01'), originalCreditor: null, accountType: 'credit_card', accountStatus: 'open', balance: 5000, isNegative: false })] });
    expect(result.kind).toBe('gone');
  });

  it('is gone when the new report has no rows at all', () => {
    expect(classifyDeletion({ baseline: base, bureau: 'experian', newRows: [] })).toMatchObject({ kind: 'gone', reason: 'no_candidate' });
  });

  it('gives gone for a row with nothing in common', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ creditorName: 'ACME BANK', originalCreditor: null, accountNumber: null, dateOpened: null, accountType: 'credit_card', accountStatus: 'open', balance: null, isNegative: false })] });
    expect(result.kind).toBe('gone');
  });

  it('is present when digits, creditor and month opened agree', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ accountNumber: '****1234' })] });
    expect(result).toMatchObject({ kind: 'present', candidateId: 'new-1', stillNegative: true });
  });

  it('reports an update, not a deletion, when the account remains but is no longer negative', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ accountNumber: '****1234', isNegative: false, accountStatus: 'paid' })] });
    expect(result).toMatchObject({ kind: 'present', stillNegative: false });
  });

  it('never matches a row with disagreeing digits as the same account', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ accountNumber: '****5678' })] });
    expect(result.kind).not.toBe('present');
  });

  it('flags a possible transfer when a new collection shares the original creditor', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ id: 'new-2', creditorName: 'LVNV FUNDING', accountNumber: '****8888', dateOpened: new Date('2023-06-01') })] });
    expect(result).toMatchObject({ kind: 'uncertain', reason: 'possible_transfer', candidateId: 'new-2' });
  });

  it('flags a possible transfer when a new collection balance is within 10%', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ id: 'new-3', creditorName: 'LVNV FUNDING', originalCreditor: null, accountNumber: null, dateOpened: new Date('2023-06-01'), balance: 125000 })] });
    expect(result).toMatchObject({ kind: 'uncertain', reason: 'possible_transfer' });
  });

  it('is uncertain when a candidate matches the creditor but key signals are unavailable', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ accountNumber: null, dateOpened: null, originalCreditor: null, accountType: 'credit_card', balance: null })] });
    expect(result).toMatchObject({ kind: 'uncertain', reason: 'weak_candidate' });
  });

  it('ignores rows from other bureaus', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ bureau: 'equifax', accountNumber: '****1234' })] });
    expect(result.kind).toBe('gone');
  });

  it('is uncertain when the baseline has no tradeline identity', () => {
    const result = classifyDeletion({ baseline: { ...base, dateOpened: null }, bureau: 'experian', newRows: [] });
    expect(result).toMatchObject({ kind: 'uncertain', reason: 'no_tradeline_identity' });
  });
});

describe('tradelineIdentity', () => {
  it('uses the bureau plus tradelineMatchKey', () => {
    expect(tradelineIdentity({ bureau: 'experian', row: base, negativeItemId: 'n-1' })).toEqual({ identity: 'experian|digits:1234|2021-03', computed: true });
  });
  it('falls back to the negative item id without a date opened', () => {
    expect(tradelineIdentity({ bureau: 'experian', row: { ...base, dateOpened: null }, negativeItemId: 'n-1' })).toEqual({ identity: 'experian|item:n-1', computed: false });
  });
});

describe('scoreCandidate', () => {
  it('scores digits highest and records each signal', () => {
    const signals = scoreCandidate(base, row({ accountNumber: '****1234' }));
    expect(signals).toMatchObject({ digits: 'agree', creditor: 'agree', dateOpened: 'agree', balanceWithin10Percent: true });
    expect(signals.score).toBeGreaterThanOrEqual(80);
  });
});

describe('thresholds and boundaries', () => {
  it('exposes the documented thresholds', () => {
    expect(MATCH_THRESHOLDS).toEqual({ present: 70, review: 25 });
  });
  it('zeroes the score when digits disagree even if everything else matches', () => {
    expect(scoreCandidate(base, row({ accountNumber: '****5678' })).score).toBe(0);
  });
  it('scores a creditor-only match at exactly the review threshold', () => {
    const signals = scoreCandidate(base, row({ accountNumber: null, dateOpened: null, balance: null }));
    expect(signals.score).toBe(MATCH_THRESHOLDS.review);
  });
  it('does not call a different-month, no-digit creditor match present', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ accountNumber: null, dateOpened: new Date('2022-01-01'), balance: null })] });
    expect(result.kind).not.toBe('present');
  });
  it('does not treat a non-collection with the same balance as a transfer', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ creditorName: 'CHASE', originalCreditor: null, accountNumber: '****9999', dateOpened: new Date('2015-01-01'), accountType: 'credit_card', accountStatus: 'open', isNegative: false })] });
    expect(result.kind).toBe('gone');
  });
  it('C2: flags a transfer for a charge-off baseline whose creditor is the new collection\'s original creditor', () => {
    const baseline = { ...base, creditorName: 'CAPITAL ONE', originalCreditor: null, accountType: 'charge_off', accountStatus: 'charge_off', balance: null };
    const result = classifyDeletion({ baseline, bureau: 'experian', newRows: [row({ id: 'new-5', creditorName: 'LVNV FUNDING', originalCreditor: 'CAPITAL ONE', accountNumber: '****8888', dateOpened: new Date('2023-06-01'), balance: 999 })] });
    expect(result).toMatchObject({ kind: 'uncertain', reason: 'possible_transfer', candidateId: 'new-5' });
  });
});

describe('review fixes', () => {
  const lvnv = { id: 'new-6', creditorName: 'LVNV FUNDING', accountNumber: '****8888', dateOpened: new Date('2023-06-01') };
  it('C1: reads collection case-insensitively from type or status', () => {
    const baseline = { ...base, accountType: 'credit_card', accountStatus: 'Collection' };
    expect(classifyDeletion({ baseline, bureau: 'experian', newRows: [row({ ...lvnv, accountType: 'Collection', accountStatus: 'open' })] })).toMatchObject({ kind: 'uncertain', reason: 'possible_transfer' });
    expect(classifyDeletion({ baseline, bureau: 'experian', newRows: [row({ ...lvnv, accountType: 'credit_card', accountStatus: 'COLLECTION' })] })).toMatchObject({ kind: 'uncertain', reason: 'possible_transfer' });
  });
  it('C3: structurally different masks are unavailable, not disagree', () => {
    expect(compareMaskedDigits('517805XXXXXX1234', '517805XXXXXX')).toBe('unavailable');
    expect(compareMaskedDigits('****1234', '****1234-01')).toBe('unavailable');
  });
  it('C3: one digit off with creditor, month and balance agreeing goes to review, not gone', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ accountNumber: '****1235' })] });
    expect(result).toMatchObject({ kind: 'uncertain', reason: 'weak_candidate', candidateId: 'new-1' });
  });
  it('I1: matches creditor names across legal suffixes and abbreviations', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ creditorName: 'MIDLAND CREDIT MANAGEMENT INC', accountNumber: '****1234' })] });
    expect(result.kind).toBe('present');
  });
  it('I1: a date-only match on a negative same-bureau row is uncertain, not gone', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ creditorName: 'ACME', originalCreditor: null, accountNumber: null, accountType: 'late_payment', accountStatus: 'open', balance: null, isNegative: true })] });
    expect(result).toMatchObject({ kind: 'uncertain', reason: 'weak_candidate' });
  });
  it('I2: normalizes bureau case and whitespace', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ bureau: ' Experian ', accountNumber: '****1234' })] });
    expect(result.kind).toBe('present');
  });
  it('I2: a null-bureau row that resembles the item is uncertain, never present or gone', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ bureau: null, accountNumber: '****1234' })] });
    expect(result).toMatchObject({ kind: 'uncertain', reason: 'weak_candidate', candidateId: 'new-1' });
  });
  it('is weak_candidate, not possible_transfer, when only the month opened drifts', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ accountNumber: '****1234', dateOpened: new Date('2021-04-15') })] });
    expect(result).toMatchObject({ kind: 'uncertain', reason: 'weak_candidate' });
  });
  it('treats non-finite balances as unavailable', () => {
    expect(scoreCandidate(base, row({ balance: Number.NaN })).balanceWithin10Percent).toBeNull();
    expect(scoreCandidate({ ...base, balance: Number.POSITIVE_INFINITY }, row({})).balanceWithin10Percent).toBeNull();
  });
});

describe('N1 transfers without lineage or balance carry-over', () => {
  const chargeOff: MatchRow = { ...base, creditorName: 'CAPITAL ONE', originalCreditor: null, accountType: 'charge_off', accountStatus: 'charge_off', balance: 0, dateOpened: new Date('2019-03-15') };
  const midland = (overrides: Partial<MatchRow> = {}) => row({ id: 'new-7', creditorName: 'MIDLAND CREDIT MGMT', originalCreditor: null, accountNumber: '8123456789', accountType: 'collection', accountStatus: 'collection', dateOpened: new Date('2023-05-01'), balance: 2600, ...overrides });
  it('flags a collection with no lineage and a changed balance', () => {
    expect(classifyDeletion({ baseline: chargeOff, bureau: 'experian', newRows: [midland()] })).toMatchObject({ kind: 'uncertain', reason: 'possible_transfer', candidateId: 'new-7' });
  });
  it('flags a collection whose original creditor is only an abbreviation', () => {
    const result = classifyDeletion({ baseline: { ...chargeOff, balance: 2000 }, bureau: 'experian', newRows: [midland({ originalCreditor: 'CAP ONE' })] });
    expect(result).toMatchObject({ kind: 'uncertain', reason: 'possible_transfer' });
  });
  it('flags a transfer when the baseline balance is zero or negative', () => {
    expect(classifyDeletion({ baseline: { ...chargeOff, balance: -5 }, bureau: 'experian', newRows: [midland({ balance: 100 })] }).kind).toBe('uncertain');
  });
  it('flags a null-bureau collection too', () => {
    expect(classifyDeletion({ baseline: chargeOff, bureau: 'experian', newRows: [midland({ bureau: null })] })).toMatchObject({ kind: 'uncertain', reason: 'possible_transfer' });
  });
  it('negative control: no collection rows on the new report is still gone', () => {
    const card = midland({ accountType: 'credit_card', accountStatus: 'open', isNegative: false, balance: 5 });
    expect(classifyDeletion({ baseline: chargeOff, bureau: 'experian', newRows: [card] }).kind).toBe('gone');
  });
  it('N3: a one-month drift with one digit off still goes to review', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ accountNumber: '****1235', dateOpened: new Date('2021-04-10') })] });
    expect(result).toMatchObject({ kind: 'uncertain', reason: 'weak_candidate' });
  });
  it('N4: collection is detected by substring', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ id: 'new-8', creditorName: 'LVNV', accountNumber: '8123456789', accountType: 'Collection Account', accountStatus: 'open', originalCreditor: null, balance: 1 })] });
    expect(result).toMatchObject({ reason: 'possible_transfer' });
  });
  it('N4: an unrecognized bureau label is uncertain, never present', () => {
    for (const label of ['EXP', 'Trans Union']) {
      const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ bureau: label, accountNumber: '****1234' })] });
      expect(result).toMatchObject({ kind: 'uncertain', reason: 'weak_candidate' });
    }
  });
});

describe('findPossibleDuplicateCharges', () => {
  const detectedAt = new Date('2026-03-01T12:00:00.000Z');
  const target = {
    id: 'dc-new',
    clientId: 'client-1',
    bureau: 'experian' as const,
    creditorName: 'MIDLAND CREDIT MGMT',
    accountNumberMasked: '****1234',
  };
  const other = (overrides: Partial<DuplicateChargeCandidate> = {}): DuplicateChargeCandidate => ({
    id: 'dc-existing',
    clientId: 'client-1',
    bureau: 'experian',
    status: 'verified',
    disputeRound: 1,
    creditorName: 'Midland Credit Management LLC',
    accountNumberMasked: 'XXXX1234',
    detectedAt,
    ...overrides,
  });

  it('matches normalized creditor names and rejects empty names', () => {
    expect(sameCreditorName('MIDLAND CREDIT MGMT', 'Midland Credit Management LLC')).toBe(true);
    expect(sameCreditorName('Capital One Bank', 'CAPITAL ONE')).toBe(true);
    expect(sameCreditorName('Midland', 'LVNV Funding')).toBe(false);
    expect(sameCreditorName('', '')).toBe(false);
    expect(sameCreditorName('   ', '---')).toBe(false);
  });

  it('flags a possible duplicate when creditor and visible digits agree', () => {
    const matches = findPossibleDuplicateCharges(target, [other()]);
    expect(matches).toEqual([{
      id: 'dc-existing',
      round: 1,
      status: 'verified',
      creditorName: 'Midland Credit Management LLC',
      accountNumberMasked: 'XXXX1234',
      detectedAt,
      digits: 'agree',
    }]);
    expect(duplicateChargeMessage(matches)).toMatch(/matching account digits/i);
    expect(duplicateChargeMessage(matches)).not.toMatch(/could not be compared/i);
  });

  it('allows verification when both charges have digits and they differ', () => {
    expect(findPossibleDuplicateCharges(target, [other({ accountNumberMasked: '****5678' })])).toEqual([]);
  });

  it('flags a possible duplicate with missing-digits wording when either side has no usable digits', () => {
    for (const pair of [
      { targetNum: null, otherNum: '****1234' },
      { targetNum: '****1234', otherNum: null },
      { targetNum: null, otherNum: null },
      { targetNum: '****', otherNum: '****1234' },
      { targetNum: '****1234', otherNum: '****' },
    ]) {
      const matches = findPossibleDuplicateCharges(
        { ...target, accountNumberMasked: pair.targetNum },
        [other({ accountNumberMasked: pair.otherNum })],
      );
      expect(matches).toHaveLength(1);
      expect(matches[0].digits).toBe('unavailable');
      expect(duplicateChargeMessage(matches)).toMatch(/account numbers could not be compared/i);
    }
  });

  it('flags matching digits even when the collector reports under another name', () => {
    expect(findPossibleDuplicateCharges({ ...target, creditorName: 'MIDLAND FUNDING LLC' }, [other()])).toHaveLength(1);
    expect(findPossibleDuplicateCharges(target, [other({ creditorName: 'LVNV Funding' })])).toHaveLength(1);
  });

  it('flags a related collector name when the digits cannot be compared', () => {
    expect(findPossibleDuplicateCharges({ ...target, creditorName: 'MIDLAND FUNDING LLC', accountNumberMasked: null }, [other()])).toEqual([expect.objectContaining({ digits: 'unavailable' })]);
  });

  it('compares the last four digits when only the mask layouts differ', () => {
    expect(findPossibleDuplicateCharges({ ...target, accountNumberMasked: 'XXXX-1234' }, [other({ accountNumberMasked: '****5678' })])).toEqual([]);
    expect(findPossibleDuplicateCharges({ ...target, accountNumberMasked: 'XXXX-1234' }, [other()])).toEqual([expect.objectContaining({ digits: 'agree' })]);
  });

  it('does not flag a different creditor with no digits, a different bureau, another client, or itself', () => {
    expect(findPossibleDuplicateCharges(target, [other({ creditorName: 'LVNV Funding', accountNumberMasked: null })])).toEqual([]);
    expect(findPossibleDuplicateCharges(target, [other({ bureau: 'equifax' })])).toEqual([]);
    expect(findPossibleDuplicateCharges(target, [other({ clientId: 'client-2' })])).toEqual([]);
    expect(findPossibleDuplicateCharges(target, [other({ id: target.id })])).toEqual([]);
  });

  it.each([
    ['verified', true],
    ['invoiced', true],
    ['waived', true],
    ['detected', false],
    ['needs_review', false],
    ['rejected', false],
    ['reversed', false],
  ] as const)('status %s counts as duplicate: %s', (status, shouldMatch) => {
    const matches = findPossibleDuplicateCharges(target, [other({ status })]);
    expect(matches.length > 0).toBe(shouldMatch);
  });
});

