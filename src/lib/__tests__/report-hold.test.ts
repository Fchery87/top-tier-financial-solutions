import { describe, expect, it } from 'vitest';
import { isHeldReparse, otherHeldReports, pendingIngestion } from '@/lib/report-hold';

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

describe('otherHeldReports', () => {
  it('lists every other held report, whatever the upload order', () => {
    const row = (id: string, day: number, parserReviewStatus: string, rawData = '{"ingestionPending":true}') => ({ id, uploadedAt: new Date(2026, 0, day), parserReviewStatus, rawData });
    const rows = [row('rejected', 1, 'rejected'), row('waiting', 2, 'needs_review'), row('approved', 2, 'approved'), row('legacy', 2, 'needs_review', '{}'), row('proof', 3, 'approved'), row('later', 4, 'needs_review')];
    expect(otherHeldReports('proof', rows).map(entry => entry.id)).toEqual(['rejected', 'waiting', 'later']);
  });
});
