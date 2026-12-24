import { describe, expect, it } from 'vitest';
import { reviewCounts } from '@/lib/report-hold';

describe('reviewCounts', () => {
  it('reads the account and item counts of a report waiting for review', () => {
    expect(reviewCounts({ parserReviewStatus: 'needs_review', rawData: JSON.stringify({ accountCount: 117, negativeItemCount: 0, summary: {} }) }))
      .toEqual({ accounts: 117, items: 0 });
  });

  it.each([
    ['approved', JSON.stringify({ accountCount: 5, negativeItemCount: 1 })],
    ['needs_review', null],
    ['needs_review', 'not json'],
    ['needs_review', JSON.stringify({ accountCount: 5 })],
  ])('gives nothing for %s with %s', (parserReviewStatus, rawData) => {
    expect(reviewCounts({ parserReviewStatus, rawData })).toBeNull();
  });
});
