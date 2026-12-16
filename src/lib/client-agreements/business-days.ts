/**
 * The CROA Cancellation Window deadline (15 U.S.C. 1679e: the client may cancel "before midnight of the third
 * business day" after signing). Pure: no DB, no clock, Intl only.
 *
 * Conservative choices (owner to confirm, see ticket 09):
 * - The signing DATE is the calendar date in Pacific/Guam (UTC+10, the furthest-ahead US zone, which covers Guam and
 *   the CNMI; it is never earlier than the date in any other US state or territory, Puerto Rico and USVI included).
 * - Business days skip Saturdays, Sundays and US federal holidays (observed dates when a holiday falls on a weekend).
 * - The deadline is the very end (23:59:59.999) of the 3rd business day in Pacific/Pago_Pago (UTC-11, American
 *   Samoa), the last US zone to reach midnight, so no US client is cut short. Both choices only lengthen the window.
 */
export const CANCELLATION_BUSINESS_DAYS = 3;
export const CANCELLATION_DEADLINE_ZONE = 'Pacific/Pago_Pago';
const SIGNING_DATE_ZONE = 'Pacific/Guam';
/** American Samoa has no daylight saving time: local time is always UTC-11 (Samoa Standard Time). */
const DEADLINE_ZONE_UTC_OFFSET_HOURS = -11;
/** Intl has no stable short name for Pacific/Pago_Pago in en-US (it prints GMT-11), so the label names it itself. */
const DEADLINE_ZONE_LABEL = 'SST';

type CalendarDate = { year: number; month: number; day: number };

const dateKey = (date: CalendarDate) => `${date.year}-${date.month}-${date.day}`;

function zoneDate(instant: Date, timeZone: string): CalendarDate {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(instant);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return { year: read('year'), month: read('month'), day: read('day') };
}

/** Day of week of a calendar date, 0 = Sunday. */
function weekday(date: CalendarDate): number {
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
}

function addDays(date: CalendarDate, days: number): CalendarDate {
  const moved = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate() };
}

/** The n-th (1-based) given weekday of a month, e.g. the 3rd Monday of January. */
function nthWeekday(year: number, month: number, targetWeekday: number, n: number): CalendarDate {
  const firstWeekday = weekday({ year, month, day: 1 });
  return { year, month, day: 1 + ((targetWeekday - firstWeekday + 7) % 7) + (n - 1) * 7 };
}

function lastWeekday(year: number, month: number, targetWeekday: number): CalendarDate {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const lastWeekdayOfMonth = weekday({ year, month, day: lastDay });
  return { year, month, day: lastDay - ((lastWeekdayOfMonth - targetWeekday + 7) % 7) };
}

/** A fixed-date holiday: Saturday is observed the Friday before, Sunday the Monday after. */
function observed(year: number, month: number, day: number): CalendarDate {
  const date = { year, month, day };
  const dayOfWeek = weekday(date);
  if (dayOfWeek === 6) return addDays(date, -1);
  if (dayOfWeek === 0) return addDays(date, 1);
  return date;
}

/** The observed US federal holidays that fall in the given calendar year (plus a New Year's observed on Dec 31). */
export function federalHolidayDates(year: number): CalendarDate[] {
  return [
    observed(year, 1, 1), // New Year's Day
    nthWeekday(year, 1, 1, 3), // Birthday of Martin Luther King, Jr.
    nthWeekday(year, 2, 1, 3), // Washington's Birthday (Presidents Day)
    lastWeekday(year, 5, 1), // Memorial Day
    observed(year, 6, 19), // Juneteenth
    observed(year, 7, 4), // Independence Day
    nthWeekday(year, 9, 1, 1), // Labor Day
    nthWeekday(year, 10, 1, 2), // Columbus Day
    observed(year, 11, 11), // Veterans Day
    nthWeekday(year, 11, 4, 4), // Thanksgiving Day
    observed(year, 12, 25), // Christmas Day
  ];
}

function isBusinessDay(date: CalendarDate): boolean {
  const dayOfWeek = weekday(date);
  if (dayOfWeek === 0 || dayOfWeek === 6) return false;
  // Neighbouring years cover a New Year's Day observed on December 31.
  const holidays = new Set([date.year - 1, date.year, date.year + 1].flatMap(federalHolidayDates).map(dateKey));
  return !holidays.has(dateKey(date));
}

/** The calendar date `days` business days after `start` (the start date itself is never counted). */
export function addBusinessDaysToDate(start: CalendarDate, days: number): CalendarDate {
  let current = start;
  let counted = 0;
  while (counted < days) {
    current = addDays(current, 1);
    if (isBusinessDay(current)) counted++;
  }
  return current;
}

/** End of the 3rd business day after signing (23:59:59.999 in Pacific/Pago_Pago), as an instant. */
export function computeCancellationDeadline(signedAt: Date): Date {
  const due = addBusinessDaysToDate(zoneDate(signedAt, SIGNING_DATE_ZONE), CANCELLATION_BUSINESS_DAYS);
  return new Date(Date.UTC(due.year, due.month - 1, due.day, 23 - DEADLINE_ZONE_UTC_OFFSET_HOURS, 59, 59, 999));
}

/**
 * The deadline every reader must use: the later of the one stored at signing and the one recomputed from `signedAt`.
 * Agreements signed under the older (UTC, weekend-only) rule can therefore only get a longer window, never a shorter
 * one. Null when there is neither a stored deadline nor a signing time.
 */
export function effectiveCancellationDeadline(agreement: { signedAt?: Date | null; cancellationDeadline: Date | null }): Date | null {
  const recomputed = agreement.signedAt ? computeCancellationDeadline(agreement.signedAt) : null;
  const stored = agreement.cancellationDeadline;
  if (stored && recomputed) return stored.getTime() >= recomputed.getTime() ? stored : recomputed;
  return stored ?? recomputed;
}

const EASTERN_ZONE = 'America/New_York';

/** The same instant in US Eastern time, e.g. "6:59 AM ET the next day" (computed, so daylight saving is handled). */
function formatEasternReading(deadline: Date): string {
  const time = new Intl.DateTimeFormat('en-US', { timeZone: EASTERN_ZONE, hour: 'numeric', minute: '2-digit' }).format(deadline);
  const deadlineDay = zoneDate(deadline, CANCELLATION_DEADLINE_ZONE);
  const easternDay = zoneDate(deadline, EASTERN_ZONE);
  const dayOffset = Math.round(
    (Date.UTC(easternDay.year, easternDay.month - 1, easternDay.day) - Date.UTC(deadlineDay.year, deadlineDay.month - 1, deadlineDay.day)) / 86_400_000,
  );
  const when = dayOffset === 0 ? '' : dayOffset === 1 ? ' the next day' : dayOffset === -1 ? ' the previous day' : '';
  return `${time} ET${when}`;
}

/**
 * A client-facing rendering of the deadline with time and zone, in the deadline zone and in US Eastern time, e.g.
 * "Wednesday, May 27, 2026 at 11:59 PM SST (6:59 AM ET the next day)" (Samoa Standard Time, UTC-11).
 */
export function formatCancellationDeadline(deadline: Date): string {
  const formatted = new Intl.DateTimeFormat('en-US', {
    timeZone: CANCELLATION_DEADLINE_ZONE,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(deadline);
  // Node versions differ on whether the date and time are joined by ", " or " at ".
  return `${formatted.replace(/, (\d{1,2}:\d{2})/, ' at $1')} ${DEADLINE_ZONE_LABEL} (${formatEasternReading(deadline)})`;
}
