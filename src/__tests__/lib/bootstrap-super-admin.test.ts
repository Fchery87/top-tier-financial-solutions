// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { bootstrapTokenMatches, decideFirstSuperAdminBootstrap } from '@/lib/bootstrap-super-admin';

const ok = { configuredToken: 'tok-123', providedToken: 'tok-123', email: ' Owner@Company.com ', password: 'a-long-enough-pw', superAdminCount: 0 };

describe('first super_admin bootstrap guard', () => {
  it('allows the first super_admin with a matching token and normalizes the email', () => {
    expect(decideFirstSuperAdminBootstrap(ok)).toEqual({ ok: true, email: 'owner@company.com' });
  });

  it.each([
    ['token not configured', { configuredToken: undefined }, 'BOOTSTRAP_TOKEN_NOT_CONFIGURED'],
    ['token configured empty', { configuredToken: '' }, 'BOOTSTRAP_TOKEN_NOT_CONFIGURED'],
    ['--token missing', { providedToken: undefined }, 'BOOTSTRAP_TOKEN_MISMATCH'],
    ['--token wrong', { providedToken: 'tok-124' }, 'BOOTSTRAP_TOKEN_MISMATCH'],
    ['--token a prefix of the real one', { providedToken: 'tok-12' }, 'BOOTSTRAP_TOKEN_MISMATCH'],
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
    expect(bootstrapTokenMatches('short', 'a-much-longer-token-value')).toBe(false);
    expect(bootstrapTokenMatches(undefined, 'x')).toBe(false);
  });
});
