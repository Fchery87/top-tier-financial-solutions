import { createHash, timingSafeEqual } from 'node:crypto';
import { MAX_INVITE_PASSWORD_LENGTH, MIN_INVITE_PASSWORD_LENGTH } from '@/lib/invites/password-policy';

export type BootstrapRefusal =
  | 'BOOTSTRAP_TOKEN_NOT_CONFIGURED'
  | 'BOOTSTRAP_TOKEN_MISMATCH'
  | 'SUPER_ADMIN_EXISTS'
  | 'EMAIL_INVALID'
  | 'PASSWORD_LENGTH';

const sha256 = (value: string) => createHash('sha256').update(value).digest();

/** Compares SHA-256 digests with timingSafeEqual, so the length of the secret never leaks through timing. */
export function bootstrapTokenMatches(configured: string | undefined, provided: string | undefined): boolean {
  if (!configured || !provided) return false;
  return timingSafeEqual(sha256(configured), sha256(provided));
}

/**
 * Pure guard for `scripts/bootstrap-first-super-admin.ts`: the CLI may create the first super_admin only when the
 * operator holds the configured token (env value and `--token` argument agree), no super_admin exists yet, and the
 * credentials are well formed. It touches no DB; the CLI loads `superAdminCount` and re-checks it under a lock.
 */
export function decideFirstSuperAdminBootstrap(facts: {
  configuredToken: string | undefined;
  providedToken: string | undefined;
  email: string | undefined;
  password: string | undefined;
  superAdminCount: number;
}): { ok: true; email: string } | { ok: false; reason: BootstrapRefusal } {
  if (!facts.configuredToken) return { ok: false, reason: 'BOOTSTRAP_TOKEN_NOT_CONFIGURED' };
  if (!bootstrapTokenMatches(facts.configuredToken, facts.providedToken)) return { ok: false, reason: 'BOOTSTRAP_TOKEN_MISMATCH' };
  if (facts.superAdminCount > 0) return { ok: false, reason: 'SUPER_ADMIN_EXISTS' };
  const email = facts.email?.trim().toLowerCase() ?? '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return { ok: false, reason: 'EMAIL_INVALID' };
  const length = facts.password?.length ?? 0;
  if (length < MIN_INVITE_PASSWORD_LENGTH || length > MAX_INVITE_PASSWORD_LENGTH) return { ok: false, reason: 'PASSWORD_LENGTH' };
  return { ok: true, email };
}
