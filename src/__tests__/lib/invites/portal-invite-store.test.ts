// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { hashInviteToken } from '@/lib/invites/tokens';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/auth', () => ({ auth: { $context: Promise.resolve({ password: { hash: async (value: string) => `hashed:${value.length}` } }) } }));

const now = new Date('2026-12-14T12:00:00.000Z');
const token = 'A'.repeat(43);
const openInvite = { id: 'inv-1', clientId: 'c-1', email: 'pat@example.com', expiresAt: new Date(now.getTime() + 60_000), usedAt: null, revokedAt: null };
const client = { id: 'c-1', email: 'Pat@Example.com', userId: null, archivedAt: null, firstName: 'enc', lastName: 'enc' };

function readsFor(invite: unknown, clientRow: unknown, registered: boolean, ...inTransaction: unknown[]) {
  dbMock.select
    .mockReturnValueOnce(queryChain(invite ? [invite] : []))
    .mockReturnValueOnce(queryChain(clientRow ? [clientRow] : []))
    .mockReturnValueOnce(queryChain(registered ? [{ id: 'u-x' }] : []));
  for (const rows of inTransaction) dbMock.select.mockReturnValueOnce(queryChain(rows));
}
const lockRow = [{ id: 'c-1', email: 'Pat@Example.com', userId: null, archivedAt: null }];

describe('acceptPortalInvite', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  });

  it('creates the account, marks the invite used and links the client in one transaction', async () => {
    readsFor(openInvite, client, false, lockRow);
    const claim = queryChain([{ id: 'inv-1' }]);
    const usedBy = queryChain(undefined);
    const link = queryChain([{ id: 'c-1' }]);
    dbMock.update.mockReturnValueOnce(claim).mockReturnValueOnce(usedBy).mockReturnValueOnce(link);
    const insert = queryChain(undefined);
    dbMock.insert.mockReturnValue(insert);
    const { acceptPortalInvite } = await import('@/lib/invites/portal-invite-store');

    const result = await acceptPortalInvite({ token, password: 'a-strong-password', now });

    expect(result).toEqual({ ok: true, email: 'pat@example.com' });
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
    expect(claim.set).toHaveBeenCalledWith({ usedAt: now, updatedAt: now });
    const [userRow, accountRow] = insert.values.mock.calls.map((call) => call[0]);
    expect(userRow).toMatchObject({ email: 'pat@example.com', name: 'pat', role: 'user' });
    expect(JSON.stringify(userRow)).not.toContain('Pat Client');
    expect(accountRow).toMatchObject({ providerId: 'credential', userId: userRow.id, accountId: userRow.id, password: 'hashed:17' });
    expect(link.set).toHaveBeenCalledWith({ userId: userRow.id, updatedAt: now });
    expect(insert.values.mock.calls[2][0]).toMatchObject({ action: 'portal_invite.accepted', actorUserId: userRow.id, subjectId: 'c-1' });
  });

  it('locks the client row FOR UPDATE before claiming the invite, the same order as issuing', async () => {
    readsFor(openInvite, client, false, lockRow);
    dbMock.update.mockReturnValueOnce(queryChain([{ id: 'inv-1' }])).mockReturnValueOnce(queryChain(undefined)).mockReturnValueOnce(queryChain([{ id: 'c-1' }]));
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { acceptPortalInvite } = await import('@/lib/invites/portal-invite-store');
    await acceptPortalInvite({ token, password: 'a-strong-password', now });
    const lock = dbMock.select.mock.results[3].value as ReturnType<typeof queryChain>;
    expect(lock.for).toHaveBeenCalledWith('update');
    expect(lock.for.mock.invocationCallOrder[0]).toBeLessThan(dbMock.update.mock.invocationCallOrder[0]);
  });

  it.each([
    ['the email changed', { ...lockRow[0], email: 'new@example.com' }, 400, 'INVITE_REVOKED'],
    ['the client was archived', { ...lockRow[0], archivedAt: now }, 400, 'INVITE_REVOKED'],
    ['the client was linked', { ...lockRow[0], userId: 'u-other' }, 409, 'CLIENT_ALREADY_LINKED'],
  ])('rechecks the client under the lock and refuses before claiming when %s', async (_label, locked, status, code) => {
    readsFor(openInvite, client, false, [locked]);
    const { acceptPortalInvite } = await import('@/lib/invites/portal-invite-store');
    await expect(acceptPortalInvite({ token, password: 'a-strong-password', now })).resolves.toMatchObject({ ok: false, status, code });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('answers 409 INVITE_RETRY when Postgres reports a deadlock or serialization failure', async () => {
    for (const code of ['40P01', '40001']) {
      vi.resetAllMocks();
      dbMock.transaction.mockRejectedValueOnce(Object.assign(new Error('deadlock detected'), { code }));
      readsFor(openInvite, client, false);
      const { acceptPortalInvite } = await import('@/lib/invites/portal-invite-store');
      await expect(acceptPortalInvite({ token, password: 'a-strong-password', now })).resolves.toMatchObject({ ok: false, status: 409, code: 'INVITE_RETRY', message: 'Please try again.' });
    }
  });

  it('looks the invite up by the SHA-256 hash of the token', async () => {
    readsFor(null, null, false);
    const { acceptPortalInvite } = await import('@/lib/invites/portal-invite-store');
    await acceptPortalInvite({ token, password: 'a-strong-password', now });
    const where = (dbMock.select.mock.results[0].value as ReturnType<typeof queryChain>).where.mock.calls[0][0] as SQL;
    const { params } = new PgDialect().sqlToQuery(where);
    expect(params).toEqual([hashInviteToken(token)]);
  });

  it.each([
    ['an unknown token', null, client, false, 400, 'INVITE_INVALID'],
    ['an expired token', { ...openInvite, expiresAt: new Date(0) }, client, false, 400, 'INVITE_EXPIRED'],
    ['a revoked token', { ...openInvite, revokedAt: now }, client, false, 400, 'INVITE_REVOKED'],
    ['a used token', { ...openInvite, usedAt: now }, client, false, 409, 'INVITE_USED'],
    ['a client already linked', openInvite, { ...client, userId: 'u-other' }, false, 409, 'CLIENT_ALREADY_LINKED'],
    ['an email registered to another user', openInvite, client, true, 409, 'EMAIL_ALREADY_REGISTERED'],
    ['an archived client', openInvite, { ...client, archivedAt: now }, false, 400, 'INVITE_REVOKED'],
  ])('refuses %s without writing anything', async (_label, invite, clientRow, registered, status, code) => {
    readsFor(invite, clientRow, registered);
    const { acceptPortalInvite } = await import('@/lib/invites/portal-invite-store');
    const result = await acceptPortalInvite({ token, password: 'a-strong-password', now });
    expect(result).toMatchObject({ ok: false, status, code });
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it('refuses a malformed token before any read', async () => {
    const { acceptPortalInvite } = await import('@/lib/invites/portal-invite-store');
    await expect(acceptPortalInvite({ token: 'nope', password: 'a-strong-password', now })).resolves.toMatchObject({ status: 400, code: 'INVITE_INVALID' });
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it.each([
    ['used', { ...openInvite, usedAt: now }, 409, 'INVITE_USED'],
    ['revoked', { ...openInvite, revokedAt: now }, 400, 'INVITE_REVOKED'],
    ['expired', { ...openInvite, expiresAt: new Date(now.getTime() - 1) }, 400, 'INVITE_EXPIRED'],
  ])('reports the accurate reason when the claim matches no row (%s in the meantime)', async (_label, current, status, code) => {
    readsFor(openInvite, client, false, lockRow, [current]);
    dbMock.update.mockReturnValueOnce(queryChain([]));
    const { acceptPortalInvite } = await import('@/lib/invites/portal-invite-store');
    await expect(acceptPortalInvite({ token, password: 'a-strong-password', now })).resolves.toMatchObject({ ok: false, status, code });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('rolls back when the client was linked concurrently', async () => {
    readsFor(openInvite, client, false, lockRow);
    dbMock.update.mockReturnValueOnce(queryChain([{ id: 'inv-1' }])).mockReturnValueOnce(queryChain(undefined)).mockReturnValueOnce(queryChain([]));
    dbMock.insert.mockReturnValue(queryChain(undefined));
    const { acceptPortalInvite } = await import('@/lib/invites/portal-invite-store');
    await expect(acceptPortalInvite({ token, password: 'a-strong-password', now })).resolves.toMatchObject({ status: 409, code: 'CLIENT_ALREADY_LINKED' });
  });

  it('maps a concurrent registration of the same email to 409', async () => {
    readsFor(openInvite, client, false, lockRow);
    dbMock.update.mockReturnValueOnce(queryChain([{ id: 'inv-1' }]));
    const failing = queryChain(undefined);
    failing.values.mockImplementation(() => { throw Object.assign(new Error('dup'), { code: '23505', constraint: 'user_email_unique' }); });
    dbMock.insert.mockReturnValue(failing);
    const { acceptPortalInvite } = await import('@/lib/invites/portal-invite-store');
    await expect(acceptPortalInvite({ token, password: 'a-strong-password', now })).resolves.toMatchObject({ status: 409, code: 'EMAIL_ALREADY_REGISTERED' });
  });
});

describe('issuePortalInvite', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof dbMock) => unknown) => callback(dbMock));
  });

  it('revokes the open invite, stores only the token hash, and returns the raw token once', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'c-1', email: 'Pat@Example.com', userId: null, archivedAt: null }])).mockReturnValueOnce(queryChain([]));
    const revoke = queryChain(undefined);
    dbMock.update.mockReturnValue(revoke);
    const insert = queryChain(undefined);
    dbMock.insert.mockReturnValue(insert);
    const { issuePortalInvite } = await import('@/lib/invites/portal-invite-store');

    const result = await issuePortalInvite({ clientId: 'c-1', actorUserId: 'staff-1', now });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(revoke.set).toHaveBeenCalledWith({ revokedAt: now, updatedAt: now });
    const inviteRow = insert.values.mock.calls[0][0];
    expect(inviteRow).toMatchObject({ clientId: 'c-1', email: 'pat@example.com', tokenHash: hashInviteToken(result.token), createdById: 'staff-1' });
    expect(JSON.stringify(insert.values.mock.calls)).not.toContain(result.token);
    expect(result.expiresAt.getTime() - now.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it.each([
    ['a missing client', [], false, 404, 'CLIENT_NOT_FOUND'],
    ['an archived client', [{ id: 'c-1', email: 'a@b.co', userId: null, archivedAt: now }], false, 409, 'CLIENT_ARCHIVED'],
    ['a linked client', [{ id: 'c-1', email: 'a@b.co', userId: 'u-1', archivedAt: null }], false, 409, 'CLIENT_ALREADY_LINKED'],
    ['an email that already has an account', [{ id: 'c-1', email: 'a@b.co', userId: null, archivedAt: null }], true, 409, 'EMAIL_ALREADY_REGISTERED'],
  ])('refuses %s', async (_label, rows, registered, status, code) => {
    dbMock.select.mockReturnValueOnce(queryChain(rows)).mockReturnValueOnce(queryChain(registered ? [{ id: 'u' }] : []));
    const { issuePortalInvite } = await import('@/lib/invites/portal-invite-store');
    await expect(issuePortalInvite({ clientId: 'c-1', actorUserId: 'staff-1', now })).resolves.toMatchObject({ ok: false, status, code });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });
});
