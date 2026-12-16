// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  computeCancellationDeadline,
  effectiveCancellationDeadline,
  federalHolidayDates,
  formatCancellationDeadline,
} from '@/lib/client-agreements/business-days';
import { decideClientCancellation } from '@/lib/client-agreements/cancellation-window';

// American Samoa is UTC-11 all year: 23:59:59.999 SST is 10:59:59.999 UTC the next day.
const endOfDaySamoa = (ymd: string) => {
  const d = new Date(`${ymd}T10:59:59.999Z`);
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
  it('Monday 10:00 Eastern sign is already Tuesday in Guam: deadline is the end of Friday (Samoa), never shorter than the Eastern reading', () => {
    const signed = new Date('2026-12-14T15:00:00.000Z'); // Mon 10:00 EST = Tue 01:00 ChST
    expect(iso(computeCancellationDeadline(signed))).toBe(iso(endOfDaySamoa('2026-12-18')));
  });

  it('Friday 21:00 Eastern sign counts Friday as the signing date: Mon, Tue, Wed', () => {
    const signed = new Date('2026-12-12T02:00:00.000Z'); // Fri 2026-12-11 21:00 EST
    expect(iso(computeCancellationDeadline(signed))).toBe(iso(endOfDaySamoa('2026-12-16')));
  });

  it('skips a federal holiday inside the window (Memorial Day 2026-05-25)', () => {
    const signed = new Date('2026-05-21T16:00:00.000Z'); // Thu 12:00 EDT = Fri 02:00 ChST: (Mon holiday) Tue, Wed, Thu
    expect(iso(computeCancellationDeadline(signed))).toBe(iso(endOfDaySamoa('2026-05-28')));
  });

  it('skips Thanksgiving week correctly', () => {
    const signed = new Date('2026-11-24T16:00:00.000Z'); // Tue noon EST = Wed 02:00 ChST: (Thu holiday) Fri, Mon, Tue
    expect(iso(computeCancellationDeadline(signed))).toBe(iso(endOfDaySamoa('2026-12-01')));
  });

  it('a signing late Sunday Eastern counts the Guam date (already Monday): Tue, Wed, Thu', () => {
    const signed = new Date('2026-12-14T03:30:00.000Z'); // Sun 22:30 EST = Mon 13:30 ChST
    expect(iso(computeCancellationDeadline(signed))).toBe(iso(endOfDaySamoa('2026-12-17')));
  });

  it('Puerto Rico / USVI: Monday 23:30 Atlantic is already Tuesday in Guam, so the window is never shorter than Atlantic reads it', () => {
    const signed = new Date('2026-12-15T03:30:00.000Z'); // Mon 23:30 AST (UTC-4)
    const deadline = computeCancellationDeadline(signed);
    expect(iso(deadline)).toBe(iso(endOfDaySamoa('2026-12-18')));
    expect(deadline.getTime()).toBeGreaterThanOrEqual(endOfDaySamoa('2026-12-17').getTime()); // Atlantic reading: Mon -> Thu
  });

  it('Guam / CNMI: Monday 08:00 Chamorro is Sunday evening in New York, but the Guam Monday is the signing date', () => {
    const signed = new Date('2026-12-13T22:00:00.000Z'); // Mon 2026-12-14 08:00 ChST (UTC+10)
    const deadline = computeCancellationDeadline(signed);
    expect(iso(deadline)).toBe(iso(endOfDaySamoa('2026-12-17')));
    expect(deadline.getTime()).toBeGreaterThanOrEqual(endOfDaySamoa('2026-12-17').getTime());
  });

  it('American Samoa: Friday 20:00 Samoa time still ends the 3rd business day at 23:59:59.999 Samoa time', () => {
    const signed = new Date('2026-12-12T07:00:00.000Z'); // Fri 2026-12-11 20:00 SST (UTC-11)
    const deadline = computeCancellationDeadline(signed);
    expect(iso(deadline)).toBe(iso(endOfDaySamoa('2026-12-16'))); // Mon, Tue, Wed
    // Midnight Wednesday night in Samoa has not passed one millisecond before the deadline.
    expect(deadline.getTime() - 1).toBeLessThan(new Date('2026-12-17T11:00:00.000Z').getTime());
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
    expect(iso(effectiveCancellationDeadline({ signedAt, cancellationDeadline: oldStored })!)).toBe(iso(endOfDaySamoa('2026-05-28')));
    expect(decideClientCancellation({ status: 'signed', signedAt, cancellationDeadline: oldStored }, new Date('2026-05-27T20:00:00.000Z'))).toEqual({ allowed: true });
  });

  it('keeps a stored deadline that is later than the recomputed one', () => {
    const later = new Date('2026-06-30T00:00:00.000Z');
    expect(effectiveCancellationDeadline({ signedAt, cancellationDeadline: later })).toEqual(later);
  });

  it('falls back to what exists and is null with neither', () => {
    expect(effectiveCancellationDeadline({ cancellationDeadline: oldStored })).toEqual(oldStored);
    expect(effectiveCancellationDeadline({ signedAt, cancellationDeadline: null })).toEqual(endOfDaySamoa('2026-05-28'));
    expect(effectiveCancellationDeadline({ cancellationDeadline: null })).toBeNull();
  });
});

describe('formatCancellationDeadline', () => {
  it('shows date, time and zone', () => {
    expect(formatCancellationDeadline(endOfDaySamoa('2026-12-17'))).toBe('Thursday, December 17, 2026 at 11:59 PM SST (5:59 AM ET the next day)');
    // Daylight saving time moves the Eastern reading by an hour; it is computed, never hardcoded.
    expect(formatCancellationDeadline(endOfDaySamoa('2026-05-28'))).toBe('Thursday, May 28, 2026 at 11:59 PM SST (6:59 AM ET the next day)');
    expect(formatCancellationDeadline(endOfDaySamoa('2026-03-11'))).toBe('Wednesday, March 11, 2026 at 11:59 PM SST (6:59 AM ET the next day)');
    expect(formatCancellationDeadline(endOfDaySamoa('2026-03-05'))).toBe('Thursday, March 5, 2026 at 11:59 PM SST (5:59 AM ET the next day)');
  });
});
