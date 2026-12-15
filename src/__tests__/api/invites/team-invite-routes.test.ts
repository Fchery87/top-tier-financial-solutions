// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => ({ issueTeamInvite: vi.fn(), revokeTeamInvite: vi.fn(), listTeamInvites: vi.fn(), acceptTeamInvite: vi.fn() }));
const sendInviteEmailMock = vi.hoisted(() => vi.fn());
const authLimitMock = vi.hoisted(() => vi.fn());
const sensitiveLimitMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/capability-denial', () => ({ capabilityDeniedResponse: async (response: Response) => response }));
vi.mock('@/lib/invites/team-invite-store', () => storeMock);
vi.mock('@/lib/invites/invite-email', () => ({ sendInviteEmail: sendInviteEmailMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
vi.mock('@/db/client', () => ({ db: {} }));
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  authLimiter: { limit: authLimitMock },
  sensitiveLimiter: { limit: sensitiveLimitMock },
}));

const token = 'Q'.repeat(43);
const allowed = { success: true, limit: 10, remaining: 9, reset: 1_800_000_000 };
const owner = { id: 'owner-1', email: 'owner@example.com', role: 'super_admin' };

function post(url: string, body: unknown) {
  return new NextRequest(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

beforeEach(() => {
  vi.resetAllMocks();
  authLimitMock.mockResolvedValue(allowed);
  sensitiveLimitMock.mockResolvedValue(allowed);
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://crm.example.com');
  vi.stubEnv('BETTER_AUTH_BASE_URL', '');
});

describe('POST /api/workspace/team/invite', () => {
  const url = 'http://localhost/api/workspace/team/invite';

  it('requires team:manage', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/team/invite/route');
    const response = await POST(post(url, { email: 'new@example.com', role: 'staff' }));
    expect(response.status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('team:manage');
    expect(storeMock.issueTeamInvite).not.toHaveBeenCalled();
  });

  it.each(['staff', 'admin'])('creates a %s invite and returns the one-time link', async (role) => {
    requireCapabilityMock.mockResolvedValue(owner);
    const expiresAt = new Date('2026-12-21T00:00:00.000Z');
    storeMock.issueTeamInvite.mockResolvedValue({ ok: true, inviteId: 'ti-1', token, email: 'new@example.com', role, expiresAt });
    sendInviteEmailMock.mockResolvedValue(true);
    const { POST } = await import('@/app/api/workspace/team/invite/route');

    const response = await POST(post(url, { email: 'new@example.com', role, send_email: true }));

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      invite_id: 'ti-1', email: 'new@example.com', role, expires_at: expiresAt.toISOString(),
      invite_url: `https://crm.example.com/invite/team#${token}`, email_sent: true,
    });
    expect(storeMock.issueTeamInvite).toHaveBeenCalledWith(expect.objectContaining({ email: 'new@example.com', role, actorUserId: 'owner-1' }));
  });

  it.each(['super_admin', 'user', 'owner'])('refuses to invite the %s role', async (role) => {
    requireCapabilityMock.mockResolvedValue(owner);
    const { POST } = await import('@/app/api/workspace/team/invite/route');
    const response = await POST(post(url, { email: 'new@example.com', role }));
    expect(response.status).toBe(403);
    expect(storeMock.issueTeamInvite).not.toHaveBeenCalled();
  });

  it('refuses a role above the inviter even if the capability is granted to them', async () => {
    requireCapabilityMock.mockResolvedValue({ ...owner, role: 'staff' });
    const { POST } = await import('@/app/api/workspace/team/invite/route');
    const response = await POST(post(url, { email: 'new@example.com', role: 'admin' }));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: 'ROLE_NOT_ALLOWED' });
  });

  it('rejects an invalid email with 400', async () => {
    requireCapabilityMock.mockResolvedValue(owner);
    const { POST } = await import('@/app/api/workspace/team/invite/route');
    const response = await POST(post(url, { email: 'nope', role: 'staff' }));
    expect(response.status).toBe(400);
  });

  it('passes through the 409 for an email that already has an account', async () => {
    requireCapabilityMock.mockResolvedValue(owner);
    storeMock.issueTeamInvite.mockResolvedValue({ ok: false, status: 409, code: 'EMAIL_ALREADY_REGISTERED', message: 'taken' });
    const { POST } = await import('@/app/api/workspace/team/invite/route');
    const response = await POST(post(url, { email: 'taken@example.com', role: 'staff' }));
    expect(response.status).toBe(409);
  });

  it('is rate limited', async () => {
    sensitiveLimitMock.mockResolvedValue({ ...allowed, success: false });
    const { POST } = await import('@/app/api/workspace/team/invite/route');
    expect((await POST(post(url, { email: 'new@example.com', role: 'staff' }))).status).toBe(429);
  });
});

describe('GET /api/workspace/team/invite and DELETE /api/workspace/team/invite/[id]', () => {
  it('lists invites for team managers only', async () => {
    requireCapabilityMock.mockResolvedValue(owner);
    const at = new Date('2026-12-14T00:00:00.000Z');
    storeMock.listTeamInvites.mockResolvedValue([{ id: 'ti-1', email: 'new@example.com', role: 'staff', state: 'open', createdAt: at, expiresAt: at }]);
    const { GET } = await import('@/app/api/workspace/team/invite/route');
    const response = await GET();
    await expect(response.json()).resolves.toEqual({ invites: [{ id: 'ti-1', email: 'new@example.com', role: 'staff', state: 'open', created_at: at.toISOString(), expires_at: at.toISOString() }] });
    expect(requireCapabilityMock).toHaveBeenCalledWith('team:manage');
  });

  it('revokes an open invite, and 404s one that is not open', async () => {
    requireCapabilityMock.mockResolvedValue(owner);
    storeMock.revokeTeamInvite.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const { DELETE } = await import('@/app/api/workspace/team/invite/[id]/route');
    const request = () => new NextRequest('http://localhost/api/workspace/team/invite/ti-1', { method: 'DELETE' });
    expect((await DELETE(request(), { params: Promise.resolve({ id: 'ti-1' }) })).status).toBe(200);
    expect((await DELETE(request(), { params: Promise.resolve({ id: 'ti-1' }) })).status).toBe(404);
  });
});

describe('POST /api/public/team-invite/accept', () => {
  const url = 'http://localhost/api/public/team-invite/accept';

  it('creates the account and points the new member at sign-in', async () => {
    storeMock.acceptTeamInvite.mockResolvedValue({ ok: true, email: 'new@example.com' });
    const { POST } = await import('@/app/api/public/team-invite/accept/route');
    const response = await POST(post(url, { token, name: 'New Member', password: 'a-strong-password' }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, email: 'new@example.com', redirect_to: '/workspace' });
  });

  it.each([[400, 'INVITE_EXPIRED'], [400, 'INVITE_REVOKED'], [409, 'INVITE_USED'], [409, 'INVITE_RETRY'], [409, 'EMAIL_ALREADY_REGISTERED']])('answers %i for %s', async (status, code) => {
    storeMock.acceptTeamInvite.mockResolvedValue({ ok: false, status, code, message: 'no' });
    const { POST } = await import('@/app/api/public/team-invite/accept/route');
    const response = await POST(post(url, { token, name: 'New Member', password: 'a-strong-password' }));
    expect(response.status).toBe(status);
  });

  it('cannot choose its own role', async () => {
    const { POST } = await import('@/app/api/public/team-invite/accept/route');
    const response = await POST(post(url, { token, name: 'X', password: 'a-strong-password', role: 'super_admin' }));
    expect(response.status).toBe(400);
    expect(storeMock.acceptTeamInvite).not.toHaveBeenCalled();
  });

  it('is rate limited', async () => {
    authLimitMock.mockResolvedValue({ ...allowed, success: false });
    const { POST } = await import('@/app/api/public/team-invite/accept/route');
    expect((await POST(post(url, { token, name: 'X', password: 'a-strong-password' }))).status).toBe(429);
  });
});
