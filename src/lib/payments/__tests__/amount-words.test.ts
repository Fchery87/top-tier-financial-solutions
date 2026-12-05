import { describe, expect, it } from 'vitest';
import { amountInWords } from '@/lib/payments/amount-words';

describe('amountInWords', () => {
  it('writes dollars and cents', () => {
    expect(amountInWords(12345)).toBe('One hundred twenty-three and 45/100 dollars');
    expect(amountInWords(0)).toBe('Zero and 00/100 dollars');
    expect(amountInWords(100000)).toBe('One thousand and 00/100 dollars');
    expect(amountInWords(250050)).toBe('Two thousand five hundred and 50/100 dollars');
    expect(amountInWords(100000000)).toBe('One million and 00/100 dollars');
    expect(amountInWords(1900)).toBe('Nineteen and 00/100 dollars');
  });
  it('rejects negative or fractional cents', () => {
    expect(() => amountInWords(-1)).toThrow(RangeError);
    expect(() => amountInWords(1.5)).toThrow(RangeError);
  });
});
