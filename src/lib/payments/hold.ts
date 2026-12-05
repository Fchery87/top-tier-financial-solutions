const DAY_MS = 24 * 60 * 60 * 1000;

/** Advance notice of a varying-amount debit: collection waits this many days after the notice. */
export const DEFAULT_NOTICE_HOLD_DAYS = 10;
export const HOLD_DAYS_MIN = 10;

export function holdExpiresAt(basis: Date, holdDays: number): Date {
  return new Date(basis.getTime() + holdDays * DAY_MS);
}
