import { describe, expect, it } from 'vitest';
import { isHeldReparse, pendingIngestion } from '@/lib/report-hold';

describe('pendingIngestion', () => {
  it.each([
    ['null', null, false],
    ['a summary without a marker', '{"accountCount":3}', false],
    ['ingestionPending', '{"ingestionPending":true}', true],
    ['parserReviewReason', '{"parserReviewReason":"low confidence"}', true],
    ['non-JSON (conservative)', 'not json{', true],
    ['a JSON array', '[1,2]', false],
  ])('%s -> %s', (_label, raw, expected) => expect(pendingIngestion(raw)).toBe(expected));
});

describe('isHeldReparse', () => {
  const marker = '{"ingestionPending":true}';
  it.each([
    ['needs_review', marker, true],
    ['rejected', marker, true],
    ['approved', marker, false],
    ['needs_review', '{"accountCount":3}', false],
    ['rejected', null, false],
  ])('%s with %s -> %s', (parserReviewStatus, rawData, expected) => expect(isHeldReparse({ parserReviewStatus, rawData })).toBe(expected));
});
