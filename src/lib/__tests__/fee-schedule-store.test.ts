import { describe, expect, it } from 'vitest';
import { itemsToPrices, pricesToItems } from '@/lib/fee-schedule-store';

describe('fee schedule item mapping', () => {
  it('round-trips prices through rows', () => {
    const prices = { deletion: { collection: 15000, other: 10000 }, credit_audit: 9900 };
    const items = pricesToItems(prices);
    expect(items).toEqual(expect.arrayContaining([
      { chargeKind: 'deletion', itemType: 'collection', amountCents: 15000 },
      { chargeKind: 'deletion', itemType: 'other', amountCents: 10000 },
      { chargeKind: 'credit_audit', itemType: null, amountCents: 9900 },
    ]));
    expect(itemsToPrices(items)).toEqual(prices);
  });
});
