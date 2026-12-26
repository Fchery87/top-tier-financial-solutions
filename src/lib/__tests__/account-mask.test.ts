import { describe, expect, it } from 'vitest';
import { isAlreadyMaskedAccount, lastFour, maskAccountNumber } from '@/lib/account-mask';

describe('maskAccountNumber', () => {
  it.each(['XXXX1234', '****7890', 'xxxx-xxxx-1234', '••••1234'])('passes %s through', (value) => {
    expect(maskAccountNumber(value)).toBe(value);
  });
  it.each([
    ['XYZ4417123456789', '****6789'],
    ['4417-X-123456789', '****6789'],
    ['X12345678', '****5678'],
    ['4417123456789', '****6789'],
  ])('re-masks %s', (value, expected) => {
    expect(maskAccountNumber(value)).toBe(expected);
  });
  it('handles short and empty values', () => {
    expect(maskAccountNumber('1234')).toBe('****');
    expect(maskAccountNumber('ab')).toBe('****');
    expect(maskAccountNumber('')).toBeNull();
    expect(maskAccountNumber(null)).toBeNull();
  });
});

describe('isAlreadyMaskedAccount', () => {
  it.each(['XXXX1234', '****7890', 'xxxx-xxxx-1234', '••••1234', '****A1B2'])('accepts masked value %s with four visible chars', (value) => {
    expect(isAlreadyMaskedAccount(value)).toBe(true);
    expect(isAlreadyMaskedAccount(value, { requireFourVisible: true })).toBe(true);
  });

  it.each(['XXXX', '****', 'xxxx-xxxx', '••••', '****12', 'XXXX-123'])('accepts all-mask or short-tail %s generally, but rejects when four visible chars are required', (value) => {
    expect(isAlreadyMaskedAccount(value)).toBe(true);
    expect(isAlreadyMaskedAccount(value, { requireFourVisible: true })).toBe(false);
  });

  it.each([
    'ABX12345678',
    'XYZ4417123456789',
    '4417-X-123456789',
    '1234-XXXX-5678',
    'ACCT98765432',
    '4111222233334444',
    'X1234',
    '****12345',
    '--1234',
    '  1234',
    '',
    null,
    undefined,
  ])('rejects unmasked or partially masked value %j', (value) => {
    expect(isAlreadyMaskedAccount(value)).toBe(false);
    expect(isAlreadyMaskedAccount(value, { requireFourVisible: true })).toBe(false);
  });
});

describe('lastFour', () => {
  it('returns only the last four visible characters', () => {
    expect(lastFour('****7890')).toBe('7890');
    expect(lastFour('xxxx-xxxx-1234')).toBe('1234');
    expect(lastFour('****')).toBeNull();
    expect(lastFour(null)).toBeNull();
  });
});
