import { bootstrapTokenEquals, isUsableBootstrapToken } from '@/lib/bootstrap-token';
import { MAX_INVITE_PASSWORD_LENGTH, MIN_INVITE_PASSWORD_LENGTH } from '@/lib/invites/password-policy';

export type BootstrapRefusal =
  | 'BOOTSTRAP_TOKEN_NOT_CONFIGURED'
  | 'BOOTSTRAP_TOKEN_MISMATCH'
  | 'SUPER_ADMIN_EXISTS'
  | 'EMAIL_INVALID'
  | 'PASSWORD_LENGTH'
  | 'EMAIL_ALREADY_REGISTERED';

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
  if (!isUsableBootstrapToken(facts.configuredToken)) return { ok: false, reason: 'BOOTSTRAP_TOKEN_NOT_CONFIGURED' };
  if (!bootstrapTokenEquals(facts.configuredToken, facts.providedToken)) return { ok: false, reason: 'BOOTSTRAP_TOKEN_MISMATCH' };
  if (facts.superAdminCount > 0) return { ok: false, reason: 'SUPER_ADMIN_EXISTS' };
  const email = facts.email?.trim().toLowerCase() ?? '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return { ok: false, reason: 'EMAIL_INVALID' };
  const length = facts.password?.length ?? 0;
  if (length < MIN_INVITE_PASSWORD_LENGTH || length > MAX_INVITE_PASSWORD_LENGTH) return { ok: false, reason: 'PASSWORD_LENGTH' };
  return { ok: true, email };
}

/**
 * Describes a failure without echoing its message. Drizzle wraps the driver error and its message embeds the SQL
 * parameters (bcrypt hash, email, name), so only the error name and the Postgres `code`/`constraint` found along
 * the `cause` chain are printed. Never the message, params or stack.
 */
export function describeBootstrapError(error: unknown): string {
  const safe = (value: unknown, pattern: RegExp) => (typeof value === 'string' && pattern.test(value) ? value : undefined);
  const parts: string[] = [];
  const name = error instanceof Error ? safe(error.name, /^[A-Za-z0-9_]{1,64}$/) : undefined;
  parts.push(name ?? 'Error');
  let code: string | undefined;
  let constraint: string | undefined;
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    const record = current as Record<string, unknown>;
    code ??= safe(record.code, /^[A-Z0-9]{5}$/);
    constraint ??= safe(record.constraint, /^[A-Za-z0-9_]{1,63}$/);
    current = record.cause;
  }
  if (code) parts.push(`code=${code}`);
  if (constraint) parts.push(`constraint=${constraint}`);
  return parts.join(' ');
}
