import { createHash, timingSafeEqual } from 'node:crypto';

export const BOOTSTRAP_TOKEN_HEADER = 'x-bootstrap-token';

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

export function isBootstrapTokenConfigured(): boolean {
  return Boolean(process.env.BOOTSTRAP_SUPER_ADMIN_TOKEN?.trim());
}

/**
 * True only when BOOTSTRAP_SUPER_ADMIN_TOKEN is set and `presented` equals it. Both sides are hashed to
 * equal-length digests before the constant-time compare, so neither length nor content leaks through timing.
 */
export function matchesBootstrapToken(presented: string | null | undefined): boolean {
  const expected = process.env.BOOTSTRAP_SUPER_ADMIN_TOKEN?.trim();
  if (!expected || typeof presented !== 'string' || presented.length === 0) return false;
  return timingSafeEqual(digest(presented), digest(expected));
}
