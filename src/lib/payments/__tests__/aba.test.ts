import { describe, expect, it } from 'vitest';
import { isValidAccountNumber, isValidRoutingNumber } from '@/lib/payments/aba';

describe('isValidRoutingNumber', () => {
  it('accepts numbers with a good ABA checksum', () => {
    expect(isValidRoutingNumber('021000021')).toBe(true);
    expect(isValidRoutingNumber('011401533')).toBe(true);
  });
  it('rejects a bad checksum, wrong length and non-digits', () => {
    expect(isValidRoutingNumber('021000022')).toBe(false);
    expect(isValidRoutingNumber('02100002')).toBe(false);
    expect(isValidRoutingNumber('0210000211')).toBe(false);
    expect(isValidRoutingNumber('02100002a')).toBe(false);
    expect(isValidRoutingNumber('')).toBe(false);
  });
});

describe('isValidAccountNumber', () => {
  it('accepts 4 to 17 digits only', () => {
    expect(isValidAccountNumber('1234')).toBe(true);
    expect(isValidAccountNumber('12345678901234567')).toBe(true);
    expect(isValidAccountNumber('123')).toBe(false);
    expect(isValidAccountNumber('123456789012345678')).toBe(false);
    expect(isValidAccountNumber('12 34')).toBe(false);
    expect(isValidAccountNumber('12a4')).toBe(false);
  });
});
