import { describe, expect, it } from 'vitest';
import { composeRoundLines, lineDescription } from '@/lib/round-invoice';

const charge = (id: string, amountCents: number) => ({ id, creditorName: 'Midland Credit', itemType: 'collection' as const, bureau: 'experian' as const, amountCents });
const credit = (chargeId: string, amountCents: number) => ({ chargeId, creditorName: 'LVNV Funding', bureau: 'equifax' as const, amountCents });

describe('composeRoundLines', () => {
  it('lists each charge and totals them', () => {
    const result = composeRoundLines([charge('c-1', 15000), charge('c-2', 20000)], []);
    expect(result.totalCents).toBe(35000);
    expect(result.lines.map((line) => line.amountCents)).toEqual([15000, 20000]);
  });

  it('applies credits only while the total stays above zero', () => {
    const result = composeRoundLines([charge('c-1', 15000)], [credit('r-1', 10000), credit('r-2', 10000)]);
    expect(result.appliedCreditChargeIds).toEqual(['r-1']);
    expect(result.totalCents).toBe(5000);
    expect(result.lines.at(-1)).toMatchObject({ kind: 'reinsertion_credit', amountCents: -10000 });
  });

  it('never applies a credit equal to the total', () => {
    const result = composeRoundLines([charge('c-1', 10000)], [credit('r-1', 10000)]);
    expect(result.appliedCreditChargeIds).toEqual([]);
    expect(result.totalCents).toBe(10000);
  });

  it('formats line descriptions', () => {
    expect(lineDescription({ creditorName: 'Midland Credit', itemType: 'charge_off', bureau: 'transunion' })).toBe('Midland Credit, Charge-off, TransUnion');
  });

  it('applies no credits when there is nothing to bill', () => {
    const result = composeRoundLines([], [credit('r-1', 100)]);
    expect(result).toEqual({ lines: [], totalCents: 0, appliedCreditChargeIds: [] });
  });

  it('binds deletion lines to their charge and credit lines to the credited charge', () => {
    const result = composeRoundLines([charge('c-1', 15000)], [credit('r-1', 5000)]);
    expect(result.lines).toEqual([
      { kind: 'deletion', description: 'Midland Credit, Collection, Experian', amountCents: 15000, deletionChargeId: 'c-1' },
      { kind: 'reinsertion_credit', description: 'Credit: LVNV Funding reappeared on Equifax', amountCents: -5000, deletionChargeId: 'r-1' },
    ]);
  });
});
