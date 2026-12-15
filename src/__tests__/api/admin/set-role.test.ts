import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const dbMock = vi.hoisted(() => ({ execute: vi.fn() }));
const authMock = vi.hoisted(() => ({ api: { getSession: vi.fn() } }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const changeUserRoleMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/auth', () => ({ auth: authMock }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/team-role-management', () => ({ changeUserRole: changeUserRoleMock }));

const BOOTSTRAP_TOKEN = 'bootstrap-token-for-tests-only-0123456789abcdef';

describe('POST /api/workspace/set-role bootstrap compatibility', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
  });

  function bootstrapRequest(body: unknown, token?: string) {
    return new NextRequest('http://localhost/api/workspace/set-role', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: token === undefined ? {} : { 'x-bootstrap-token': token },
    });
  }

  it('refuses the first super_admin bootstrap when BOOTSTRAP_SUPER_ADMIN_TOKEN is not set', async () => {
    vi.stubEnv('BOOTSTRAP_SUPER_ADMIN_TOKEN', '');
    authMock.api.getSession.mockResolvedValue({ user: { id: 'owner-1', email: 'owner@example.com' } });
    dbMock.execute.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    const { POST } = await import('@/app/api/workspace/set-role/route');

    const response = await POST(bootstrapRequest({ email: 'owner@example.com', role: 'super_admin' }, BOOTSTRAP_TOKEN));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: 'BOOTSTRAP_TOKEN_REQUIRED' });
    expect(changeUserRoleMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing token', undefined],
    ['a wrong token', 'not-the-bootstrap-token'],
    ['a token that is a prefix of the real one', BOOTSTRAP_TOKEN.slice(0, 20)],
  ])('refuses the first super_admin bootstrap with %s', async (_label, token) => {
    vi.stubEnv('BOOTSTRAP_SUPER_ADMIN_TOKEN', BOOTSTRAP_TOKEN);
    authMock.api.getSession.mockResolvedValue({ user: { id: 'owner-1', email: 'owner@example.com' } });
    dbMock.execute.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    const { POST } = await import('@/app/api/workspace/set-role/route');

    const response = await POST(bootstrapRequest({ email: 'owner@example.com', role: 'super_admin' }, token));

    expect(response.status).toBe(403);
    expect(changeUserRoleMock).not.toHaveBeenCalled();
  });

  it('lets the signed-in user self-promote only when no super admin exists and the bootstrap token matches', async () => {
    vi.stubEnv('BOOTSTRAP_SUPER_ADMIN_TOKEN', BOOTSTRAP_TOKEN);
    authMock.api.getSession.mockResolvedValue({ user: { id: 'owner-1', email: 'owner@example.com' } });
    dbMock.execute
      .mockResolvedValueOnce({ rows: [{ count: '0' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'owner-1', email: 'owner@example.com', role: 'user' }] });
    changeUserRoleMock.mockResolvedValue({
      ok: true,
      userId: 'owner-1',
      email: 'owner@example.com',
      previousRole: 'user',
      role: 'super_admin',
    });
    const { POST } = await import('@/app/api/workspace/set-role/route');

    const response = await POST(bootstrapRequest({ email: 'owner@example.com', role: 'super_admin' }, BOOTSTRAP_TOKEN));

    expect(response.status).toBe(200);
    expect(changeUserRoleMock).toHaveBeenCalledWith({
      actorUserId: 'owner-1',
      targetUserId: 'owner-1',
      role: 'super_admin',
      bootstrap: true,
    });
  });

  it('refuses the bootstrap when the configured token is shorter than 32 characters', async () => {
    vi.stubEnv('BOOTSTRAP_SUPER_ADMIN_TOKEN', 'short-token');
    authMock.api.getSession.mockResolvedValue({ user: { id: 'owner-1', email: 'owner@example.com' } });
    dbMock.execute.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    const { POST } = await import('@/app/api/workspace/set-role/route');

    const response = await POST(bootstrapRequest({ email: 'owner@example.com', role: 'super_admin' }, 'short-token'));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: 'BOOTSTRAP_TOKEN_REQUIRED' });
    expect(changeUserRoleMock).not.toHaveBeenCalled();
  });

  it('maps a lost bootstrap race to 409 super_admin_exists', async () => {
    vi.stubEnv('BOOTSTRAP_SUPER_ADMIN_TOKEN', BOOTSTRAP_TOKEN);
    authMock.api.getSession.mockResolvedValue({ user: { id: 'owner-1', email: 'owner@example.com' } });
    dbMock.execute
      .mockResolvedValueOnce({ rows: [{ count: '0' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'owner-1', email: 'owner@example.com', role: 'user' }] });
    changeUserRoleMock.mockResolvedValue({ ok: false, code: 'super_admin_exists' });
    const { POST } = await import('@/app/api/workspace/set-role/route');

    const response = await POST(bootstrapRequest({ email: 'owner@example.com', role: 'super_admin' }, BOOTSTRAP_TOKEN));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: 'super_admin_exists' });
  });

  it('rejects a bootstrap request that attempts to promote another account', async () => {
    vi.stubEnv('BOOTSTRAP_SUPER_ADMIN_TOKEN', BOOTSTRAP_TOKEN);
    authMock.api.getSession.mockResolvedValue({ user: { id: 'owner-1', email: 'owner@example.com' } });
    dbMock.execute.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    const { POST } = await import('@/app/api/workspace/set-role/route');

    const response = await POST(bootstrapRequest({ email: 'other@example.com', role: 'super_admin' }, BOOTSTRAP_TOKEN));

    expect(response.status).toBe(403);
    expect(changeUserRoleMock).not.toHaveBeenCalled();
  });

  it('rejects malformed, oversized, and unknown role payloads before database work', async () => {
    authMock.api.getSession.mockResolvedValue({ user: { id: 'owner-1', email: 'owner@example.com' } });
    const { POST } = await import('@/app/api/workspace/set-role/route');
    const invalidPayloads = [
      [],
      { email: 'not-an-email', role: 'staff' },
      { email: `${'a'.repeat(310)}@example.com`, role: 'staff' },
      { email: 'owner@example.com', role: 'owner' },
      { email: 'owner@example.com', role: ['staff'] },
    ];

    for (const payload of invalidPayloads) {
      const response = await POST(new NextRequest('http://localhost/api/workspace/set-role', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'content-type': 'application/json' },
      }));
      expect(response.status).toBe(400);
    }

    expect(dbMock.execute).not.toHaveBeenCalled();
    expect(changeUserRoleMock).not.toHaveBeenCalled();
  });
});
