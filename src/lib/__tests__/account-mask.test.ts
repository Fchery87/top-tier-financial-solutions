import { describe, expect, it } from 'vitest';
import { lastFour, maskAccountNumber } from '@/lib/account-mask';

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

describe('lastFour', () => {
  it('returns only the last four visible characters', () => {
    expect(lastFour('****7890')).toBe('7890');
    expect(lastFour('xxxx-xxxx-1234')).toBe('1234');
    expect(lastFour('****')).toBeNull();
    expect(lastFour(null)).toBeNull();
  });
});
