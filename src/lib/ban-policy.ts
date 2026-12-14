/** Where a layout sends a user whose account is suspended. */
export const ACCOUNT_SUSPENDED_PATH = '/sign-in?error=account_suspended';

/** A ban is active when `banned` is set and it has no expiry, or the expiry is still ahead. */
export function isBanActive(
  row: { banned: boolean | null; banExpires: Date | null },
  now: Date = new Date(),
): boolean {
  if (row.banned !== true) return false;
  return row.banExpires === null || row.banExpires.getTime() > now.getTime();
}
