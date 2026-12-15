// @vitest-environment node
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateInviteToken, hashInviteToken, inviteLink, isWellFormedInviteToken } from '@/lib/invites/tokens';

afterEach(() => vi.unstubAllEnvs());

describe('invite tokens', () => {
  it('generates a 32-byte base64url token and stores only its SHA-256 hash', () => {
    const { token, tokenHash } = generateInviteToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(tokenHash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(tokenHash).not.toContain(token);
  });

  it('never repeats a token', () => {
    const tokens = new Set(Array.from({ length: 50 }, () => generateInviteToken().token));
    expect(tokens.size).toBe(50);
  });

  it('hashes deterministically', () => {
    expect(hashInviteToken('abc')).toBe(hashInviteToken('abc'));
    expect(hashInviteToken('abc')).not.toBe(hashInviteToken('abd'));
  });

  it('accepts only the token shape it issues', () => {
    expect(isWellFormedInviteToken(generateInviteToken().token)).toBe(true);
    expect(isWellFormedInviteToken('short')).toBe(false);
    expect(isWellFormedInviteToken(`${'a'.repeat(42)}=`)).toBe(false);
    expect(isWellFormedInviteToken('a'.repeat(200))).toBe(false);
  });

  it('puts the token in the URL fragment so it never reaches server logs or Referer headers', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://crm.example.com/');
    vi.stubEnv('BETTER_AUTH_BASE_URL', '');
    expect(inviteLink('portal', 'tok')).toBe('https://crm.example.com/invite/portal#tok');
    expect(inviteLink('team', 'tok')).toBe('https://crm.example.com/invite/team#tok');
  });
});
