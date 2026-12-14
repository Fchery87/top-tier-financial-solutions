// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const authMock = vi.hoisted(() => ({ getSession: vi.fn() }));
const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/lib/auth', () => ({ auth: { api: authMock } }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));

// The suite setup fakes the closed-account check; this suite tests the real one.
vi.mock('@/lib/portal-account', async () => vi.importActual('@/lib/portal-account'));

import { getPortalSessionUser } from '@/lib/portal-session';
import { isPortalAccountClosed } from '@/lib/portal-account';
import { GET as getTasks } from '@/app/api/portal/tasks/route';

describe('portal access for archived clients (closed account)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.getSession.mockResolvedValue({ user: { id: 'u1', email: 'c@example.com' } });
  });

  it('getPortalSessionUser returns null while the client is archived', async () => {
    dbMock.select.mockReturnValue(queryChain([{ archivedAt: new Date('2026-12-01T00:00:00Z') }]));
    await expect(getPortalSessionUser()).resolves.toBeNull();
  });

  it('a portal route answers 401 for an archived client and reads no client data', async () => {
    dbMock.select.mockReturnValue(queryChain([{ archivedAt: new Date('2026-12-01T00:00:00Z') }]));
    const response = await getTasks();
    expect(response.status).toBe(401);
    expect(dbMock.select).toHaveBeenCalledTimes(1);
  });

  it('restoring the client (archived_at cleared) reopens the portal with no other state', async () => {
    dbMock.select.mockReturnValue(queryChain([{ archivedAt: null }]));
    await expect(getPortalSessionUser()).resolves.toMatchObject({ id: 'u1' });
  });

  it('with several client rows the account is closed only when every one is archived', async () => {
    const archived = { archivedAt: new Date('2026-12-01T00:00:00Z') };
    dbMock.select.mockReturnValueOnce(queryChain([archived, { archivedAt: null }]));
    await expect(isPortalAccountClosed('u1')).resolves.toBe(false);
    dbMock.select.mockReturnValueOnce(queryChain([{ archivedAt: null }, archived]));
    await expect(isPortalAccountClosed('u1')).resolves.toBe(false);
    dbMock.select.mockReturnValueOnce(queryChain([archived, archived]));
    await expect(isPortalAccountClosed('u1')).resolves.toBe(true);
  });

  it('a user with no client row is not closed, and a failed read fails closed', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    await expect(isPortalAccountClosed('u1')).resolves.toBe(false);
    dbMock.select.mockImplementationOnce(() => { throw new Error('db down'); });
    await expect(isPortalAccountClosed('u1')).resolves.toBe(true);
  });
});
