import { describe, expect, it } from 'vitest';
import { decideReimportRequest, REIMPORT_AFTER_DAYS } from '@/lib/client-requests/rules';

const firstSentAt = new Date('2026-12-01T00:00:00Z');
const day = (n: number) => new Date(firstSentAt.getTime() + n * 86400_000);
const base = { round: 2, firstSentAt, disputesInRound: 4, responsesInRound: 0, hasRequestForRound: false };

describe('decideReimportRequest', () => {
  it('waits 35 days', () => {
    expect(REIMPORT_AFTER_DAYS).toBe(35);
  });
  it('opens 35 days after the round was first sent', () => {
    expect(decideReimportRequest({ ...base, now: day(34) })).toEqual({ action: 'none' });
    expect(decideReimportRequest({ ...base, now: day(35) })).toEqual({ action: 'open', round: 2 });
  });
  it('opens early when every dispute in the round has a response', () => {
    expect(decideReimportRequest({ ...base, responsesInRound: 4, now: day(20) })).toEqual({ action: 'open', round: 2 });
    expect(decideReimportRequest({ ...base, responsesInRound: 3, now: day(20) })).toEqual({ action: 'none' });
  });
  it('never opens twice for a round', () => {
    expect(decideReimportRequest({ ...base, hasRequestForRound: true, now: day(40) })).toEqual({ action: 'none' });
  });
  it('ignores an empty round', () => {
    expect(decideReimportRequest({ ...base, disputesInRound: 0, now: day(40) })).toEqual({ action: 'none' });
  });
});
