import { describe, expect, it } from 'vitest';
import { maySameCompany, normalizeCreditorName } from '@/lib/creditor-name';

describe('maySameCompany', () => {
  it.each([
    ['Portfolio Recovery', 'Portfolio Recovery Associates LLC'],
    ['ACME Services, Inc.', 'Acme'],
    ['Sample Bank N.A.', 'sample bank'],
  ])('notes that %s and %s may be one company, which are still different names', (a, b) => {
    expect(maySameCompany(a, b)).toBe(true);
    expect(normalizeCreditorName(a)).not.toBe(normalizeCreditorName(b));
  });

  it.each([
    ['Portfolio Recovery', 'portfolio  recovery'],
    ['Midland Credit', 'Midland Funding'],
    ['Capital One', 'Capital'],
    ['LLC', 'Inc'],
  ])('says nothing about %s and %s', (a, b) => {
    expect(maySameCompany(a, b)).toBe(false);
  });
});
