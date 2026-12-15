// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { decideFirstSuperAdminBootstrap, describeBootstrapError } from '@/lib/bootstrap-super-admin';
import { bootstrapTokenEquals } from '@/lib/bootstrap-token';

const TOKEN = 'bootstrap-token-0123456789-abcdefghijkl';
const ok = { configuredToken: TOKEN, providedToken: TOKEN, email: ' Owner@Company.com ', password: 'a-long-enough-pw', superAdminCount: 0 };

describe('first super_admin bootstrap guard', () => {
  it('allows the first super_admin with a matching token and normalizes the email', () => {
    expect(decideFirstSuperAdminBootstrap(ok)).toEqual({ ok: true, email: 'owner@company.com' });
  });

  it.each([
    ['token not configured', { configuredToken: undefined }, 'BOOTSTRAP_TOKEN_NOT_CONFIGURED'],
    ['token configured empty', { configuredToken: '' }, 'BOOTSTRAP_TOKEN_NOT_CONFIGURED'],
    ['token shorter than 32 characters', { configuredToken: 'tok-123', providedToken: 'tok-123' }, 'BOOTSTRAP_TOKEN_NOT_CONFIGURED'],
    ['token is 32 characters only because of padding', { configuredToken: `  ${'a'.repeat(20)}  `, providedToken: 'a'.repeat(20) }, 'BOOTSTRAP_TOKEN_NOT_CONFIGURED'],
    ['--token missing', { providedToken: undefined }, 'BOOTSTRAP_TOKEN_MISMATCH'],
    ['--token wrong', { providedToken: `${TOKEN}x` }, 'BOOTSTRAP_TOKEN_MISMATCH'],
    ['--token a prefix of the real one', { providedToken: TOKEN.slice(0, -1) }, 'BOOTSTRAP_TOKEN_MISMATCH'],
    ['a super_admin already exists', { superAdminCount: 1 }, 'SUPER_ADMIN_EXISTS'],
    ['email missing', { email: undefined }, 'EMAIL_INVALID'],
    ['email malformed', { email: 'not-an-email' }, 'EMAIL_INVALID'],
    ['password missing', { password: undefined }, 'PASSWORD_LENGTH'],
    ['password 11 characters', { password: 'x'.repeat(11) }, 'PASSWORD_LENGTH'],
    ['password 129 characters', { password: 'x'.repeat(129) }, 'PASSWORD_LENGTH'],
  ])('refuses when %s', (_label, override, reason) => {
    expect(decideFirstSuperAdminBootstrap({ ...ok, ...override })).toEqual({ ok: false, reason });
  });

  it('checks the token before revealing whether a super_admin exists', () => {
    expect(decideFirstSuperAdminBootstrap({ ...ok, providedToken: 'wrong', superAdminCount: 3 })).toEqual({ ok: false, reason: 'BOOTSTRAP_TOKEN_MISMATCH' });
  });

  it('accepts 12 and 128 character passwords', () => {
    expect(decideFirstSuperAdminBootstrap({ ...ok, password: 'x'.repeat(12) }).ok).toBe(true);
    expect(decideFirstSuperAdminBootstrap({ ...ok, password: 'x'.repeat(128) }).ok).toBe(true);
  });

  it('compares tokens of different lengths without throwing', () => {
    expect(bootstrapTokenEquals(TOKEN, 'a-much-longer-token-value-than-the-configured-one')).toBe(false);
    expect(bootstrapTokenEquals(undefined, 'x')).toBe(false);
  });

  it('trims both sides like the HTTP path and accepts exactly 32 characters', () => {
    expect(bootstrapTokenEquals(`  ${'k'.repeat(32)}\n`, ` ${'k'.repeat(32)} `)).toBe(true);
    expect(bootstrapTokenEquals('k'.repeat(31), 'k'.repeat(31))).toBe(false);
  });
});

describe('describeBootstrapError', () => {
  const hash = '$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ0123';

  it('prints only the name and Postgres code/constraint from the cause chain, never the message', () => {
    const pgError = Object.assign(new Error(`duplicate key value for owner@company.com ${hash}`), { code: '23505', constraint: 'user_email_unique' });
    const drizzle = new Error(`Failed query: insert into "user" params: owner@company.com,Owner,${hash}`, { cause: pgError });
    drizzle.name = 'DrizzleQueryError';
    const out = describeBootstrapError(drizzle);
    expect(out).toBe('DrizzleQueryError code=23505 constraint=user_email_unique');
    expect(out).not.toContain(hash);
    expect(out).not.toContain('owner@company.com');
    expect(out).not.toContain('Failed query');
  });

  it('ignores non-conforming code or constraint values and non-errors', () => {
    expect(describeBootstrapError({ code: `leak ${hash}`, constraint: hash })).toBe('Error');
    expect(describeBootstrapError('boom owner@company.com')).toBe('Error');
    expect(describeBootstrapError(undefined)).toBe('Error');
  });
});
