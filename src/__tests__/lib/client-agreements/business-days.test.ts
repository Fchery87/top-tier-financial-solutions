// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  computeCancellationDeadline,
  effectiveCancellationDeadline,
  federalHolidayDates,
  formatCancellationDeadline,
} from '@/lib/client-agreements/business-days';
import { decideClientCancellation } from '@/lib/client-agreements/cancellation-window';

// Honolulu is UTC-10 all year: 23:59:59.999 HST is 09:59:59.999 UTC the next day.
const endOfDayHst = (ymd: string) => {
  const d = new Date(`${ymd}T09:59:59.999Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d;
};
const iso = (d: Date) => d.toISOString();

describe('federalHolidayDates', () => {
  it('computes the 2026 observed holidays', () => {
    const keys = federalHolidayDates(2026).map((d) => `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`);
    expect(keys).toEqual([
      '2026-01-01', '2026-01-19', '2026-02-16', '2026-05-25', '2026-06-19', '2026-07-03', // July 4 is a Saturday: observed Friday
      '2026-09-07', '2026-10-12', '2026-11-11', '2026-11-26', '2026-12-25',
    ]);
  });

  it('observes a Sunday holiday on Monday and a Saturday New Year on the prior Dec 31', () => {
    const keys = (y: number) => federalHolidayDates(y).map((d) => `${d.year}-${d.month}-${d.day}`);
    expect(keys(2027)).toContain('2027-12-24'); // Christmas 2027 is a Saturday
    expect(keys(2028)).toContain('2027-12-31'); // Jan 1 2028 is a Saturday
    expect(keys(2023)).toContain('2023-1-2'); // Jan 1 2023 is a Sunday
  });
});

describe('computeCancellationDeadline', () => {
  it('Monday 10:00 Eastern sign: deadline is the end of Thursday (Honolulu)', () => {
    const signed = new Date('2026-12-14T15:00:00.000Z'); // Mon 10:00 EST
    expect(iso(computeCancellationDeadline(signed))).toBe(iso(endOfDayHst('2026-12-17')));
  });

  it('Friday 21:00 Eastern sign counts Friday as the signing date: Mon, Tue, Wed', () => {
    const signed = new Date('2026-12-12T02:00:00.000Z'); // Fri 2026-12-11 21:00 EST
    expect(iso(computeCancellationDeadline(signed))).toBe(iso(endOfDayHst('2026-12-16')));
  });

  it('skips a federal holiday inside the window (Memorial Day 2026-05-25)', () => {
    const signed = new Date('2026-05-21T16:00:00.000Z'); // Thu 12:00 EDT: Fri, (Mon holiday) Tue, Wed
    expect(iso(computeCancellationDeadline(signed))).toBe(iso(endOfDayHst('2026-05-27')));
  });

  it('skips Thanksgiving week correctly', () => {
    const signed = new Date('2026-11-24T16:00:00.000Z'); // Tue: Wed, (Thu holiday) Fri, Mon
    expect(iso(computeCancellationDeadline(signed))).toBe(iso(endOfDayHst('2026-11-30')));
  });

  it('a signing late Sunday Eastern counts the Eastern date (Sunday): Mon, Tue, Wed', () => {
    const signed = new Date('2026-12-14T03:30:00.000Z'); // Sun 22:30 EST
    expect(iso(computeCancellationDeadline(signed))).toBe(iso(endOfDayHst('2026-12-16')));
  });
});

describe('cancellation decision at the boundary', () => {
  const signedAt = new Date('2026-12-14T15:00:00.000Z'); // Mon 10:00 EST
  const deadline = computeCancellationDeadline(signedAt);
  const agreement = { status: 'signed', signedAt, cancellationDeadline: deadline };

  it('allows Thursday 18:00 Eastern', () => {
    expect(decideClientCancellation(agreement, new Date('2026-12-17T23:00:00.000Z'))).toEqual({ allowed: true });
  });

  it('allows one millisecond before the deadline, refuses exactly at and after it', () => {
    expect(decideClientCancellation(agreement, new Date(deadline.getTime() - 1))).toEqual({ allowed: true });
    expect(decideClientCancellation(agreement, deadline)).toEqual({ allowed: false, reason: 'window_closed' });
    expect(decideClientCancellation(agreement, new Date(deadline.getTime() + 1))).toEqual({ allowed: false, reason: 'window_closed' });
  });
});

describe('effectiveCancellationDeadline (existing agreements)', () => {
  const signedAt = new Date('2026-05-21T16:00:00.000Z'); // Thu before Memorial Day
  // Old rule: +3 weekdays keeping the time of day, no holidays, UTC: Thu + 3 weekdays = Tue 16:00 UTC.
  const oldStored = new Date('2026-05-26T16:00:00.000Z');

  it('uses the recomputed deadline when it is later than the stored one', () => {
    expect(iso(effectiveCancellationDeadline({ signedAt, cancellationDeadline: oldStored })!)).toBe(iso(endOfDayHst('2026-05-27')));
    expect(decideClientCancellation({ status: 'signed', signedAt, cancellationDeadline: oldStored }, new Date('2026-05-27T20:00:00.000Z'))).toEqual({ allowed: true });
  });

  it('keeps a stored deadline that is later than the recomputed one', () => {
    const later = new Date('2026-06-30T00:00:00.000Z');
    expect(effectiveCancellationDeadline({ signedAt, cancellationDeadline: later })).toEqual(later);
  });

  it('falls back to what exists and is null with neither', () => {
    expect(effectiveCancellationDeadline({ cancellationDeadline: oldStored })).toEqual(oldStored);
    expect(effectiveCancellationDeadline({ signedAt, cancellationDeadline: null })).toEqual(endOfDayHst('2026-05-27'));
    expect(effectiveCancellationDeadline({ cancellationDeadline: null })).toBeNull();
  });
});

describe('formatCancellationDeadline', () => {
  it('shows date, time and zone', () => {
    expect(formatCancellationDeadline(endOfDayHst('2026-12-17'))).toBe('Thursday, December 17, 2026 at 11:59 PM HST');
  });
});
