import { describe, expect, it } from 'vitest';
import { applyCorrections, liveCorrections, type CorrectionRecord } from '@/lib/report-view/corrections';
import { columnFor, fieldsFor, readField, validateCorrectionValue } from '@/lib/report-view/correction-fields';

const record = (overrides: Partial<CorrectionRecord>): CorrectionRecord => ({
  field: 'creditor_name', originalValue: 'MIDLND FUND', correctedValue: 'Midland Funding', reason: 'Parser misread',
  createdById: 'u-1', createdAt: new Date('2026-12-01T00:00:00Z'), supersededAt: null, ...overrides,
});

const account = { creditorName: 'MIDLND FUND', accountNumber: '****1234', balance: 1200, dateOpened: new Date('2020-03-01T00:00:00Z'), originalCreditor: null, dateOfFirstDelinquency: null };
const item = { creditorName: 'MIDLND FUND', itemType: 'collection', amount: 1200, onTransunion: true, onExperian: false, onEquifax: true, originalCreditor: null, dateOfFirstDelinquency: null };

describe('validateCorrectionValue', () => {
  it.each([
    ['date_opened', '2020-03-01', true], ['date_opened', '03/01/2020', false],
    ['balance', '0', true], ['balance', '-5', false], ['balance', '12.5', false],
    ['item_type', 'collection', true], ['item_type', 'made_up', false],
    ['on_experian', 'true', true], ['on_experian', 'yes', false],
    ['account_number', '****1234', true], ['account_number', '12', false],
    ['creditor_name', '  ', false], ['original_creditor', null, true],
  ] as const)('%s %s valid=%s', (field, value, valid) => {
    expect(validateCorrectionValue(field, value).ok).toBe(valid);
  });
});

describe('validateCorrectionValue balance bounds', () => {
  it('strips leading zeros and rejects values above the integer column limit', () => {
    expect(validateCorrectionValue('balance', '007')).toEqual({ ok: true, value: '7' });
    expect(validateCorrectionValue('balance', '000')).toEqual({ ok: true, value: '0' });
    expect(validateCorrectionValue('balance', '2147483647')).toEqual({ ok: true, value: '2147483647' });
    expect(validateCorrectionValue('balance', '2147483648')).toMatchObject({ ok: false, code: 'INVALID_VALUE' });
  });
});

describe('columnFor', () => {
  it('is safe for inherited keys', () => {
    expect(columnFor('credit_account', 'constructor' as never)).toBeNull();
    expect(columnFor('credit_account', '__proto__' as never)).toBeNull();
  });
});

describe('fieldsFor', () => {
  it('limits fields by target kind', () => {
    expect(fieldsFor('credit_account')).not.toContain('item_type');
    expect(fieldsFor('negative_item')).not.toContain('account_number');
    expect(fieldsFor('negative_item')).toContain('on_experian');
  });
});

describe('readField', () => {
  it('reads a null boolean flag as false', () => {
    expect(readField('negative_item', { ...item, onExperian: null }, 'on_experian')).toBe('false');
  });
  it('returns null for a field that does not belong to the kind', () => {
    expect(readField('credit_account', account, 'item_type')).toBeNull();
  });
});

describe('applyCorrections', () => {
  it('returns the row unchanged without corrections', () => {
    expect(applyCorrections('credit_account', account, [])).toEqual({ row: account, corrected: [] });
  });

  it('applies text, number, date and boolean corrections without mutating the input', () => {
    const result = applyCorrections('negative_item', item, [
      record({}),
      record({ field: 'amount' as never }), // ignored: not a correction field
      record({ field: 'balance', originalValue: '1200', correctedValue: '900' }),
      record({ field: 'on_experian', originalValue: 'false', correctedValue: 'true' }),
      record({ field: 'date_of_first_delinquency', originalValue: null, correctedValue: '2021-06-15' }),
    ]);
    expect(result.row).toMatchObject({ creditorName: 'Midland Funding', amount: 900, onExperian: true });
    expect((result.row as unknown as { dateOfFirstDelinquency: Date }).dateOfFirstDelinquency.toISOString()).toBe('2021-06-15T00:00:00.000Z');
    expect(result.corrected.sort()).toEqual(['balance', 'creditor_name', 'date_of_first_delinquency', 'on_experian']);
    expect(item.creditorName).toBe('MIDLND FUND');
  });

  it('skips a record whose field is unknown without throwing', () => {
    const result = applyCorrections('credit_account', account, [record({ field: 'not_a_field' as never })]);
    expect(result).toEqual({ row: account, corrected: [] });
  });

  it('treats a null parsed flag as false when comparing', () => {
    const result = applyCorrections('negative_item', { ...item, onExperian: null }, [record({ field: 'on_experian', originalValue: null, correctedValue: 'false' })]);
    expect(result.corrected).toEqual([]);
  });

  it('uses only the live correction when one was superseded', () => {
    const result = applyCorrections('credit_account', account, [
      record({ correctedValue: 'Midland', supersededAt: new Date('2026-12-02T00:00:00Z') }),
      record({ correctedValue: 'Midland Funding LLC', createdAt: new Date('2026-12-02T00:00:00Z') }),
    ]);
    expect(result.row.creditorName).toBe('Midland Funding LLC');
  });

  it('treats a revert to the original as no correction', () => {
    const result = applyCorrections('credit_account', account, [record({ correctedValue: 'MIDLND FUND' })]);
    expect(result.corrected).toEqual([]);
    expect(result.row.creditorName).toBe('MIDLND FUND');
  });

  it('ignores a field that does not belong to the target kind', () => {
    const result = applyCorrections('credit_account', account, [record({ field: 'item_type', originalValue: 'collection', correctedValue: 'charge_off' })]);
    expect(result.corrected).toEqual([]);
  });
});

describe('liveCorrections', () => {
  it('drops superseded rows', () => {
    expect(liveCorrections([record({ supersededAt: new Date() }), record({})])).toHaveLength(1);
  });
});
