import { createHash, timingSafeEqual } from 'node:crypto';

export const BOOTSTRAP_TOKEN_HEADER = 'x-bootstrap-token';
/** Advisory-lock key shared by the bootstrap CLI and the set-role bootstrap branch so they serialize. */
export const BOOTSTRAP_ADVISORY_LOCK_KEY = 'bootstrap-first-super-admin';
/** A configured bootstrap token shorter than this (after trim) disables bootstrap in every path. */
export const MIN_BOOTSTRAP_TOKEN_LENGTH = 32;

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** True when `configured` is long enough, after trim, to be accepted as a bootstrap token. */
export function isUsableBootstrapToken(configured: string | null | undefined): boolean {
  return typeof configured === 'string' && configured.trim().length >= MIN_BOOTSTRAP_TOKEN_LENGTH;
}

export function isBootstrapTokenConfigured(): boolean {
  return isUsableBootstrapToken(process.env.BOOTSTRAP_SUPER_ADMIN_TOKEN);
}

/**
 * Pure comparison used by both the HTTP branch and the CLI guard. Trims both sides, refuses an unusable (short)
 * configured token, hashes both sides to equal-length digests before the constant-time compare, so neither length
 * nor content leaks through timing.
 */
export function bootstrapTokenEquals(configured: string | null | undefined, presented: string | null | undefined): boolean {
  if (!isUsableBootstrapToken(configured) || typeof presented !== 'string') return false;
  const given = presented.trim();
  if (given.length === 0) return false;
  return timingSafeEqual(digest(given), digest((configured as string).trim()));
}

/** True only when BOOTSTRAP_SUPER_ADMIN_TOKEN is usable and `presented` equals it. */
export function matchesBootstrapToken(presented: string | null | undefined): boolean {
  return bootstrapTokenEquals(process.env.BOOTSTRAP_SUPER_ADMIN_TOKEN, presented);
}
