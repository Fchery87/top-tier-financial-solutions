import { describe, expect, it } from 'vitest';
import { deletionPriceFor, flatDeletionPrices, parseFeePrices, priceTableHtml, renderPriceTable } from '@/lib/fee-terms';

const prices = { deletion: { collection: 15000, charge_off: 20000, other: 10000 }, credit_audit: 9900 };

describe('fee terms', () => {
  it('parses valid prices and rejects bad ones', () => {
    expect(parseFeePrices(JSON.stringify(prices))).toEqual(prices);
    expect(() => parseFeePrices('{"deletion":{"collection":150}}')).toThrow(/other/);
    expect(() => parseFeePrices('{"deletion":{"other":-1}}')).toThrow();
    expect(() => parseFeePrices('{"deletion":{"other":10.5}}')).toThrow();
    expect(() => parseFeePrices('{"deletion":{"other":100,"medical":5}}')).toThrow();
    expect(() => parseFeePrices('not json')).toThrow();
  });

  it('prices an item by type and falls back to other', () => {
    expect(deletionPriceFor(prices, 'charge_off')).toBe(20000);
    expect(deletionPriceFor(prices, 'repossession')).toBe(10000);
  });

  it('builds flat prices for legacy single-amount agreements', () => {
    expect(flatDeletionPrices(12500)).toEqual({ deletion: { other: 12500 } });
  });

  it('renders a readable table with the fallback last and the audit fee', () => {
    expect(renderPriceTable(prices)).toEqual([
      'Collection deletion, per bureau: $150.00',
      'Charge-off deletion, per bureau: $200.00',
      'Any other item deletion, per bureau: $100.00',
      'Credit audit: $99.00',
    ]);
  });

  it('escapes nothing it does not need to and returns a table', () => {
    expect(priceTableHtml(prices)).toContain('<table');
    expect(priceTableHtml(prices)).toContain('$150.00');
  });

  it('can omit the fallback deletion line for credit audit terms', () => {
    const prices = { deletion: { other: 10000 }, credit_audit: 9900 };
    expect(renderPriceTable(prices, { omitFallback: true })).toEqual(['Credit audit: $99.00']);
    expect(priceTableHtml(prices, { omitFallback: true })).not.toContain('Any other item');
    expect(renderPriceTable(prices)).toContain('Any other item deletion, per bureau: $100.00');
  });
});
