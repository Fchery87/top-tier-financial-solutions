import { timingSafeEqual } from 'crypto';

/**
 * Constant-time check of `Authorization: Bearer $CRON_SECRET` for every `/api/cron/*` route.
 * False when no secret is configured, so an unset secret never opens the route.
 */
export function isAuthorizedCronRequest(request: Request): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false;
  const provided = Buffer.from(request.headers.get('authorization') ?? '');
  const wanted = Buffer.from(`Bearer ${expected}`);
  return provided.length === wanted.length && timingSafeEqual(provided, wanted);
}
