import { addCalendarMonths } from '@/lib/billing-readiness';

export const REINSERTION_WINDOW_MONTHS = 6;

function utcDay(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/** True when a report dated `reappearedOn` falls on or after the issue day and on or before the window's last day. */
export function isWithinReinsertionWindow(issuedAt: Date, reappearedOn: Date): boolean {
  const end = addCalendarMonths(issuedAt, REINSERTION_WINDOW_MONTHS).getTime();
  const day = utcDay(reappearedOn);
  return day >= utcDay(issuedAt) && day <= end;
}
