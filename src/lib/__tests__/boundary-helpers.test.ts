// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parsePagination } from '@/lib/pagination';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { isInternalPath } from '@/lib/internal-path';
import { isBanActive } from '@/lib/ban-policy';
import { decideMfaRequirement } from '@/lib/mfa';

describe('parsePagination', () => {
  const parse = (query: string, defaultLimit = 20) => parsePagination(new URLSearchParams(query), { defaultLimit });

  it('uses defaults when nothing is given', () => {
    expect(parse('')).toEqual({ page: 1, limit: 20, offset: 0 });
  });

  it('clamps an oversized limit to 100', () => {
    expect(parse('limit=999999').limit).toBe(100);
  });

  it.each(['abc', '', 'NaN', '1e999', '12abc'])('falls back to the default for the invalid limit %j', (raw) => {
    expect(parse(`limit=${raw}`, 10).limit).toBe(10);
  });

  it.each(['0', '-5'])('clamps the non-positive limit %s up to 1', (raw) => {
    expect(parse(`limit=${raw}`).limit).toBe(1);
  });

  it('clamps page to at least 1 and computes the offset', () => {
    expect(parse('page=-3&limit=10')).toEqual({ page: 1, limit: 10, offset: 0 });
    expect(parse('page=3&limit=10')).toEqual({ page: 3, limit: 10, offset: 20 });
    expect(parse('page=abc').page).toBe(1);
  });
});

describe('isAuthorizedCronRequest', () => {
  afterEach(() => vi.unstubAllEnvs());
  const request = (authorization?: string) =>
    new Request('http://localhost/api/cron/x', authorization ? { headers: { authorization } } : {});

  it('accepts the exact bearer secret', () => {
    vi.stubEnv('CRON_SECRET', 's3cret-value');
    expect(isAuthorizedCronRequest(request('Bearer s3cret-value'))).toBe(true);
  });

  it.each([undefined, 'Bearer wrong', 'Bearer s3cret-valuX', 'Bearer s3cret-value-longer', 's3cret-value'])(
    'rejects the authorization header %j',
    (header) => {
      vi.stubEnv('CRON_SECRET', 's3cret-value');
      expect(isAuthorizedCronRequest(request(header))).toBe(false);
    },
  );

  it('rejects everything when no secret is configured', () => {
    vi.stubEnv('CRON_SECRET', '');
    expect(isAuthorizedCronRequest(request('Bearer '))).toBe(false);
    expect(isAuthorizedCronRequest(request('Bearer undefined'))).toBe(false);
  });
});

describe('isInternalPath', () => {
  it.each(['/workspace', '/workspace/disputes?tab=1', '/portal'])('accepts %s', (path) => {
    expect(isInternalPath(path)).toBe(true);
  });

  it.each(['//evil.example', '/\\evil.example', '/\\/evil.example', '\\\\evil.example', 'https://evil.example', 'workspace', '', '/%5Cevil.example', '/\tevil'])(
    'rejects %j',
    (path) => {
      expect(isInternalPath(path)).toBe(false);
    },
  );
});

describe('isBanActive', () => {
  const now = new Date('2026-12-13T12:00:00Z');

  it('is active for a ban with no expiry', () => {
    expect(isBanActive({ banned: true, banExpires: null }, now)).toBe(true);
  });

  it('is active for a ban that expires in the future', () => {
    expect(isBanActive({ banned: true, banExpires: new Date('2026-12-14T00:00:00Z') }, now)).toBe(true);
  });

  it('is not active once the ban has expired', () => {
    expect(isBanActive({ banned: true, banExpires: new Date('2026-12-12T00:00:00Z') }, now)).toBe(false);
  });

  it.each([false, null])('is not active when banned is %s', (banned) => {
    expect(isBanActive({ banned, banExpires: null }, now)).toBe(false);
  });
});

describe('decideMfaRequirement for high-sensitivity capabilities', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(['payments:reveal_bank_details', 'team:manage'] as const)(
    'requires TOTP for %s in production even when team MFA is optional',
    (capability) => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('MFA_REQUIRED_FOR_TEAM', '');
      expect(decideMfaRequirement({ role: 'super_admin', twoFactorEnabled: false, capability })).toBe('enrollment_required');
      expect(decideMfaRequirement({ role: 'super_admin', twoFactorEnabled: true, capability })).toBe('enrolled');
    },
  );

  it('does not require it for ordinary capabilities in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('MFA_REQUIRED_FOR_TEAM', '');
    expect(decideMfaRequirement({ role: 'staff', twoFactorEnabled: false, capability: 'disputes:read' })).toBe('not_required');
  });

  it('leaves sensitive capabilities optional outside production unless opted in', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('MFA_REQUIRED_FOR_TEAM', '');
    expect(decideMfaRequirement({ role: 'admin', twoFactorEnabled: false, capability: 'payments:reveal_bank_details' })).toBe('not_required');
    vi.stubEnv('MFA_REQUIRED_FOR_SENSITIVE', 'true');
    expect(decideMfaRequirement({ role: 'admin', twoFactorEnabled: false, capability: 'payments:reveal_bank_details' })).toBe('enrollment_required');
  });
});
