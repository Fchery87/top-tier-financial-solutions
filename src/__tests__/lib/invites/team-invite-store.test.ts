// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { hashInviteToken } from '@/lib/invites/tokens';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/auth', () => ({ auth: { $context: Promise.resolve({ password: { hash: async () => 'hashed' } }) } }));

const now = new Date('2026-12-14T12:00:00.000Z');
const token = 'B'.repeat(43);
const openInvite = { id: 'ti-1', email: 'new.staff@example.com', role: 'admin', expiresAt: new Date(now.getTime() + 60_000), usedAt: null, revokedAt: null };

describe('team invite store', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  });

  it('issues an invite with a hashed token, lowercased email and the chosen role, revoking the open one', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    const revoke = queryChain(undefined);
    dbMock.update.mockReturnValue(revoke);
    const insert = queryChain(undefined);
    dbMock.insert.mockReturnValue(insert);
    const { issueTeamInvite } = await import('@/lib/invites/team-invite-store');

    const result = await issueTeamInvite({ email: ' New.Staff@Example.com ', role: 'staff', actorUserId: 'owner', now });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(revoke.set).toHaveBeenCalledWith({ revokedAt: now });
    expect(insert.values.mock.calls[0][0]).toMatchObject({ email: 'new.staff@example.com', role: 'staff', tokenHash: hashInviteToken(result.token), createdById: 'owner' });
    expect(JSON.stringify(insert.values.mock.calls)).not.toContain(result.token);
  });

  it('refuses to invite an email that already has an account', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'u-1' }]));
    const { issueTeamInvite } = await import('@/lib/invites/team-invite-store');
    await expect(issueTeamInvite({ email: 'taken@example.com', role: 'staff', actorUserId: 'owner', now })).resolves.toMatchObject({ ok: false, status: 409, code: 'EMAIL_ALREADY_REGISTERED' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('creates the user with the invited role and marks the invite used', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([openInvite])).mockReturnValueOnce(queryChain([]));
    const claim = queryChain([{ id: 'ti-1' }]);
    dbMock.update.mockReturnValueOnce(claim).mockReturnValueOnce(queryChain(undefined));
    const insert = queryChain(undefined);
    dbMock.insert.mockReturnValue(insert);
    const { acceptTeamInvite } = await import('@/lib/invites/team-invite-store');

    await expect(acceptTeamInvite({ token, name: 'New Staff', password: 'a-strong-password', now })).resolves.toEqual({ ok: true, email: 'new.staff@example.com' });
    expect(claim.set).toHaveBeenCalledWith({ usedAt: now });
    expect(insert.values.mock.calls[0][0]).toMatchObject({ email: 'new.staff@example.com', name: 'New Staff', role: 'admin' });
  });

  it.each([
    ['unknown', null, false, 400, 'INVITE_INVALID'],
    ['expired', { ...openInvite, expiresAt: new Date(0) }, false, 400, 'INVITE_EXPIRED'],
    ['revoked', { ...openInvite, revokedAt: now }, false, 400, 'INVITE_REVOKED'],
    ['used', { ...openInvite, usedAt: now }, false, 409, 'INVITE_USED'],
    ['email taken', openInvite, true, 409, 'EMAIL_ALREADY_REGISTERED'],
    ['tampered role', { ...openInvite, role: 'super_admin' }, false, 400, 'INVITE_INVALID'],
  ])('refuses a %s invite without writing', async (_label, invite, registered, status, code) => {
    dbMock.select.mockReturnValueOnce(queryChain(invite ? [invite] : [])).mockReturnValueOnce(queryChain(registered ? [{ id: 'u' }] : []));
    const { acceptTeamInvite } = await import('@/lib/invites/team-invite-store');
    await expect(acceptTeamInvite({ token, name: 'X', password: 'a-strong-password', now })).resolves.toMatchObject({ ok: false, status, code });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('answers 409 used when the claim loses a race', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([openInvite])).mockReturnValueOnce(queryChain([]));
    dbMock.update.mockReturnValueOnce(queryChain([]));
    const { acceptTeamInvite } = await import('@/lib/invites/team-invite-store');
    await expect(acceptTeamInvite({ token, name: 'X', password: 'a-strong-password', now })).resolves.toMatchObject({ status: 409, code: 'INVITE_USED' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });
});
