import { describe, expect, it } from 'vitest';
import { decideReimportRequest, REIMPORT_AFTER_DAYS, REIMPORT_MAX_AGE_DAYS } from '@/lib/client-requests/rules';

const firstSentAt = new Date('2026-12-01T00:00:00Z');
const day = (n: number) => new Date(firstSentAt.getTime() + n * 86400_000);
const base = { round: 2, firstSentAt, disputesInRound: 4, responsesInRound: 0, hasRequestForRound: false, reportImportedSinceFirstSent: false };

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
  it('never opens when a credit report was imported after the round was first sent', () => {
    expect(decideReimportRequest({ ...base, reportImportedSinceFirstSent: true, now: day(40) })).toEqual({ action: 'none' });
    expect(decideReimportRequest({ ...base, responsesInRound: 4, reportImportedSinceFirstSent: true, now: day(20) })).toEqual({ action: 'none' });
  });
  it('never opens for a round first sent more than 120 days ago, even when fully answered', () => {
    expect(REIMPORT_MAX_AGE_DAYS).toBe(120);
    expect(decideReimportRequest({ ...base, now: day(120) })).toEqual({ action: 'open', round: 2 });
    expect(decideReimportRequest({ ...base, now: day(121) })).toEqual({ action: 'none' });
    expect(decideReimportRequest({ ...base, responsesInRound: 4, now: day(200) })).toEqual({ action: 'none' });
  });
});
