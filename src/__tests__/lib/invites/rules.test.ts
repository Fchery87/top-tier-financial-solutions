// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  INVITE_TTL_MS,
  canInviteTeamRole,
  decidePortalInviteAcceptance,
  decideTeamInviteAcceptance,
  decideTeamInviteCreator,
  isRetryableTransactionError,
  refusalForFailedClaim,
  inviteState,
} from '@/lib/invites/rules';

const now = new Date('2026-12-14T12:00:00.000Z');
const open = { usedAt: null, revokedAt: null, expiresAt: new Date(now.getTime() + 60_000) };

describe('inviteState', () => {
  it('is open before expiry when neither used nor revoked', () => {
    expect(inviteState(open, now)).toBe('open');
  });
  it('reports used before revoked or expired, so a replay gets 409', () => {
    expect(inviteState({ usedAt: now, revokedAt: now, expiresAt: new Date(0) }, now)).toBe('used');
  });
  it('reports revoked before expired', () => {
    expect(inviteState({ usedAt: null, revokedAt: now, expiresAt: new Date(0) }, now)).toBe('revoked');
  });
  it('treats the exact expiry instant as expired', () => {
    expect(inviteState({ usedAt: null, revokedAt: null, expiresAt: now }, now)).toBe('expired');
  });
  it('lasts seven days', () => {
    expect(INVITE_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});

describe('decidePortalInviteAcceptance', () => {
  const client = { userId: null, archivedAt: null, email: 'Client@Example.com' };
  const base = { invite: { ...open, email: 'client@example.com' }, client, emailRegistered: false, now };

  it('accepts an open invite for an unlinked client whose email is free', () => {
    expect(decidePortalInviteAcceptance(base)).toEqual({ ok: true });
  });
  it('refuses an unknown token with 400', () => {
    expect(decidePortalInviteAcceptance({ ...base, invite: null })).toMatchObject({ ok: false, status: 400, code: 'INVITE_INVALID' });
  });
  it('refuses an expired token with 400', () => {
    expect(decidePortalInviteAcceptance({ ...base, invite: { ...base.invite, expiresAt: new Date(0) } }))
      .toMatchObject({ ok: false, status: 400, code: 'INVITE_EXPIRED' });
  });
  it('refuses a revoked token with 400', () => {
    expect(decidePortalInviteAcceptance({ ...base, invite: { ...base.invite, revokedAt: now } }))
      .toMatchObject({ ok: false, status: 400, code: 'INVITE_REVOKED' });
  });
  it('refuses a used token with 409', () => {
    expect(decidePortalInviteAcceptance({ ...base, invite: { ...base.invite, usedAt: now } }))
      .toMatchObject({ ok: false, status: 409, code: 'INVITE_USED' });
  });
  it('refuses when the client is already linked to a user with 409', () => {
    expect(decidePortalInviteAcceptance({ ...base, client: { ...client, userId: 'u-1' } }))
      .toMatchObject({ ok: false, status: 409, code: 'CLIENT_ALREADY_LINKED' });
  });
  it('refuses when the email already belongs to another account with 409', () => {
    expect(decidePortalInviteAcceptance({ ...base, emailRegistered: true }))
      .toMatchObject({ ok: false, status: 409, code: 'EMAIL_ALREADY_REGISTERED' });
  });
  it('refuses an archived client', () => {
    expect(decidePortalInviteAcceptance({ ...base, client: { ...client, archivedAt: now } }))
      .toMatchObject({ ok: false, status: 400, code: 'INVITE_REVOKED' });
  });
  it('refuses when the client email changed after the invite was issued (the invite is bound to it)', () => {
    expect(decidePortalInviteAcceptance({ ...base, client: { ...client, email: 'new@example.com' } }))
      .toMatchObject({ ok: false, status: 400, code: 'INVITE_REVOKED' });
  });
  it('refuses when the client row is gone', () => {
    expect(decidePortalInviteAcceptance({ ...base, client: null })).toMatchObject({ ok: false, status: 400, code: 'INVITE_INVALID' });
  });
});

describe('decideTeamInviteAcceptance', () => {
  it('accepts an open invite with a free email', () => {
    expect(decideTeamInviteAcceptance({ invite: { ...open, role: 'staff' }, emailRegistered: false, now })).toEqual({ ok: true });
  });
  it('maps every closed state like the portal invite', () => {
    expect(decideTeamInviteAcceptance({ invite: null, emailRegistered: false, now })).toMatchObject({ status: 400, code: 'INVITE_INVALID' });
    expect(decideTeamInviteAcceptance({ invite: { ...open, role: 'staff', usedAt: now }, emailRegistered: false, now })).toMatchObject({ status: 409, code: 'INVITE_USED' });
    expect(decideTeamInviteAcceptance({ invite: { ...open, role: 'staff', revokedAt: now }, emailRegistered: false, now })).toMatchObject({ status: 400, code: 'INVITE_REVOKED' });
    expect(decideTeamInviteAcceptance({ invite: { ...open, role: 'staff', expiresAt: now }, emailRegistered: false, now })).toMatchObject({ status: 400, code: 'INVITE_EXPIRED' });
    expect(decideTeamInviteAcceptance({ invite: { ...open, role: 'staff' }, emailRegistered: true, now })).toMatchObject({ status: 409, code: 'EMAIL_ALREADY_REGISTERED' });
  });
  it('never honors a stored role outside staff and admin', () => {
    expect(decideTeamInviteAcceptance({ invite: { ...open, role: 'super_admin' }, emailRegistered: false, now })).toMatchObject({ status: 400, code: 'INVITE_INVALID' });
  });
});

describe('canInviteTeamRole', () => {
  it('lets a super admin invite staff and admin', () => {
    expect(canInviteTeamRole('super_admin', 'staff')).toBe(true);
    expect(canInviteTeamRole('super_admin', 'admin')).toBe(true);
  });
  it('never invites super_admin or user', () => {
    expect(canInviteTeamRole('super_admin', 'super_admin')).toBe(false);
    expect(canInviteTeamRole('super_admin', 'user')).toBe(false);
  });
  it('never lets an inviter grant a role above their own', () => {
    expect(canInviteTeamRole('staff', 'admin')).toBe(false);
    expect(canInviteTeamRole('admin', 'admin')).toBe(true);
    expect(canInviteTeamRole('staff', 'staff')).toBe(true);
    expect(canInviteTeamRole('user', 'staff')).toBe(false);
    expect(canInviteTeamRole(null, 'staff')).toBe(false);
  });
});

describe('decideTeamInviteCreator', () => {
  it('accepts a live super_admin inviting staff or admin', () => {
    expect(decideTeamInviteCreator({ role: 'super_admin', banned: false }, 'admin')).toEqual({ ok: true });
    expect(decideTeamInviteCreator({ role: 'super_admin', banned: null }, 'staff')).toEqual({ ok: true });
  });

  it.each([
    ['missing', null],
    ['banned', { role: 'super_admin', banned: true }],
    ['demoted to admin', { role: 'admin', banned: false }],
    ['demoted to staff', { role: 'staff', banned: false }],
    ['a client', { role: 'user', banned: false }],
    ['without a role', { role: null, banned: false }],
  ])('refuses 400 INVITE_REVOKED when the creator is %s', (_label, creator) => {
    expect(decideTeamInviteCreator(creator, 'staff')).toMatchObject({ ok: false, status: 400, code: 'INVITE_REVOKED' });
  });

  it('refuses a role that is not invitable even for a super_admin', () => {
    expect(decideTeamInviteCreator({ role: 'super_admin', banned: false }, 'super_admin')).toMatchObject({ ok: false, code: 'INVITE_REVOKED' });
  });
});

describe('refusalForFailedClaim', () => {
  it.each([
    ['used', { ...open, usedAt: now }, 409, 'INVITE_USED'],
    ['revoked', { ...open, revokedAt: now }, 400, 'INVITE_REVOKED'],
    ['expired', { ...open, expiresAt: now }, 400, 'INVITE_EXPIRED'],
    ['still open (unknown cause)', open, 409, 'INVITE_USED'],
    ['gone', null, 400, 'INVITE_INVALID'],
  ])('maps a %s invite', (_label, invite, status, code) => {
    expect(refusalForFailedClaim(invite, now)).toMatchObject({ ok: false, status, code });
  });
});

describe('isRetryableTransactionError', () => {
  it('recognises deadlock and serialization failures, also as a wrapped cause', () => {
    expect(isRetryableTransactionError({ code: '40P01' })).toBe(true);
    expect(isRetryableTransactionError({ code: '40001' })).toBe(true);
    expect(isRetryableTransactionError(new Error('x', { cause: { code: '40P01' } }))).toBe(true);
    expect(isRetryableTransactionError({ code: '23505' })).toBe(false);
    expect(isRetryableTransactionError(null)).toBe(false);
  });
});
