import { describe, expect, it } from 'vitest';
import { findOutOfEnumValues, toNegativeItemType } from '@/lib/enum-precheck';

describe('findOutOfEnumValues', () => {
  it('returns each unknown value once, sorted, ignoring nulls', () => {
    expect(findOutOfEnumValues(['collection', 'medical', null, 'medical', 'Charge Off'], ['collection', 'charge_off']))
      .toEqual(['Charge Off', 'medical']);
  });

  it('returns an empty list when every value is allowed', () => {
    expect(findOutOfEnumValues(['active', 'paused'], ['active', 'paused', 'cancelled'])).toEqual([]);
  });
});

describe('toNegativeItemType', () => {
  it('returns the value when it is a known item type', () => {
    expect(toNegativeItemType('collection')).toBe('collection');
  });

  it('falls back to other for unknown values', () => {
    expect(toNegativeItemType('medical')).toBe('other');
  });
});
