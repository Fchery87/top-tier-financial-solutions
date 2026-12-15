// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => ({ issuePortalInvite: vi.fn(), revokePortalInvites: vi.fn(), loadPortalAccess: vi.fn(), acceptPortalInvite: vi.fn() }));
const sendCustomEmailMock = vi.hoisted(() => vi.fn());
const logMock = vi.hoisted(() => vi.fn());
const authLimitMock = vi.hoisted(() => vi.fn());
const sensitiveLimitMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/capability-denial', () => ({ capabilityDeniedResponse: async (response: Response) => response }));
vi.mock('@/lib/invites/portal-invite-store', () => storeMock);
vi.mock('@/lib/email-service', () => ({ sendCustomEmail: sendCustomEmailMock, escapeHtml: (value: string) => value }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: logMock }));
vi.mock('@/db/client', () => ({ db: {} }));
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  authLimiter: { limit: authLimitMock },
  sensitiveLimiter: { limit: sensitiveLimitMock },
}));

const token = 'T'.repeat(43);
const params = { params: Promise.resolve({ id: 'c-1' }) };
const allowed = { success: true, limit: 10, remaining: 9, reset: 1_800_000_000 };

function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

beforeEach(() => {
  vi.resetAllMocks();
  authLimitMock.mockResolvedValue(allowed);
  sensitiveLimitMock.mockResolvedValue(allowed);
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://crm.example.com');
  vi.stubEnv('BETTER_AUTH_BASE_URL', '');
});

describe('POST /api/workspace/clients/[id]/portal-invite', () => {
  it('requires clients:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/clients/[id]/portal-invite/route');
    const response = await POST(post('http://localhost/api/workspace/clients/c-1/portal-invite', {}), params);
    expect(response.status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:write');
    expect(storeMock.issuePortalInvite).not.toHaveBeenCalled();
  });

  it('issues an invite and returns the one-time link with the token in the fragment', async () => {
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 's@x.co', role: 'staff' });
    const expiresAt = new Date('2026-12-21T12:00:00.000Z');
    storeMock.issuePortalInvite.mockResolvedValue({ ok: true, inviteId: 'inv-1', token, email: 'pat@example.com', expiresAt });
    const { POST } = await import('@/app/api/workspace/clients/[id]/portal-invite/route');

    const response = await POST(post('http://localhost/api/workspace/clients/c-1/portal-invite', {}), params);

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      invite_id: 'inv-1',
      expires_at: expiresAt.toISOString(),
      invite_url: `https://crm.example.com/invite/portal#${token}`,
      email_sent: false,
    });
    expect(storeMock.issuePortalInvite).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'c-1', actorUserId: 'staff-1' }));
    expect(sendCustomEmailMock).not.toHaveBeenCalled();
  });

  it('emails the link to the invite email when asked, and never logs the token', async () => {
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 's@x.co', role: 'staff' });
    storeMock.issuePortalInvite.mockResolvedValue({ ok: true, inviteId: 'inv-1', token, email: 'pat@example.com', expiresAt: new Date() });
    sendCustomEmailMock.mockResolvedValue({ success: false, logId: 'l', error: 'provider down' });
    const { POST } = await import('@/app/api/workspace/clients/[id]/portal-invite/route');

    const response = await POST(post('http://localhost/api/workspace/clients/c-1/portal-invite', { send_email: true }), params);

    expect(response.status).toBe(201);
    expect((await response.json()).email_sent).toBe(false);
    expect(sendCustomEmailMock).toHaveBeenCalledWith('pat@example.com', expect.any(String), expect.stringContaining(token), expect.objectContaining({ clientId: 'c-1' }));
    expect(JSON.stringify(logMock.mock.calls)).not.toContain(token);
  });

  it('passes store refusals through as JSON with their status', async () => {
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 's@x.co', role: 'staff' });
    storeMock.issuePortalInvite.mockResolvedValue({ ok: false, status: 409, code: 'CLIENT_ALREADY_LINKED', message: 'linked' });
    const { POST } = await import('@/app/api/workspace/clients/[id]/portal-invite/route');
    const response = await POST(post('http://localhost/api/workspace/clients/c-1/portal-invite', {}), params);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'linked', code: 'CLIENT_ALREADY_LINKED' });
  });

  it('rejects unknown body fields', async () => {
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 's@x.co', role: 'staff' });
    const { POST } = await import('@/app/api/workspace/clients/[id]/portal-invite/route');
    const response = await POST(post('http://localhost/api/workspace/clients/c-1/portal-invite', { email: 'attacker@example.com' }), params);
    expect(response.status).toBe(400);
    expect(storeMock.issuePortalInvite).not.toHaveBeenCalled();
  });

  it('is rate limited', async () => {
    sensitiveLimitMock.mockResolvedValue({ ...allowed, success: false, remaining: 0 });
    const { POST } = await import('@/app/api/workspace/clients/[id]/portal-invite/route');
    const response = await POST(post('http://localhost/api/workspace/clients/c-1/portal-invite', {}), params);
    expect(response.status).toBe(429);
    expect(storeMock.issuePortalInvite).not.toHaveBeenCalled();
  });

  it('returns a generic 500 when the store throws', async () => {
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 's@x.co', role: 'staff' });
    storeMock.issuePortalInvite.mockRejectedValue(new Error('relation "portal_invites" does not exist'));
    const { POST } = await import('@/app/api/workspace/clients/[id]/portal-invite/route');
    const response = await POST(post('http://localhost/api/workspace/clients/c-1/portal-invite', {}), params);
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain('relation');
    expect(logMock).toHaveBeenCalled();
  });
});

describe('DELETE and GET /api/workspace/clients/[id]/portal-invite', () => {
  it('revokes the open invite', async () => {
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 's@x.co', role: 'staff' });
    storeMock.revokePortalInvites.mockResolvedValue(1);
    const { DELETE } = await import('@/app/api/workspace/clients/[id]/portal-invite/route');
    const response = await DELETE(new NextRequest('http://localhost/api/workspace/clients/c-1/portal-invite', { method: 'DELETE' }), params);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ revoked: 1 });
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:write');
  });

  it('lists portal access in snake_case without tokens or hashes', async () => {
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 's@x.co', role: 'staff' });
    const at = new Date('2026-12-14T00:00:00.000Z');
    storeMock.loadPortalAccess.mockResolvedValue({ linked: false, archived: false, invites: [{ id: 'inv-1', state: 'open', createdAt: at, expiresAt: at, usedAt: null, revokedAt: null }] });
    const { GET } = await import('@/app/api/workspace/clients/[id]/portal-invite/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/clients/c-1/portal-invite'), params);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      linked: false,
      archived: false,
      invites: [{ id: 'inv-1', state: 'open', created_at: at.toISOString(), expires_at: at.toISOString(), used_at: null, revoked_at: null }],
    });
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:read');
  });

  it('404s for an unknown client', async () => {
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 's@x.co', role: 'staff' });
    storeMock.loadPortalAccess.mockResolvedValue(null);
    const { GET } = await import('@/app/api/workspace/clients/[id]/portal-invite/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/clients/c-1/portal-invite'), params);
    expect(response.status).toBe(404);
  });
});

describe('POST /api/portal/invite/accept', () => {
  const url = 'http://localhost/api/portal/invite/accept';

  it('accepts a valid invite and points the client at /portal', async () => {
    storeMock.acceptPortalInvite.mockResolvedValue({ ok: true, email: 'pat@example.com' });
    const { POST } = await import('@/app/api/portal/invite/accept/route');
    const response = await POST(post(url, { token, password: 'a-strong-password' }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, email: 'pat@example.com', redirect_to: '/portal' });
  });

  it.each([
    [400, 'INVITE_EXPIRED'],
    [400, 'INVITE_REVOKED'],
    [400, 'INVITE_INVALID'],
    [409, 'INVITE_USED'],
    [409, 'INVITE_RETRY'],
    [409, 'CLIENT_ALREADY_LINKED'],
    [409, 'EMAIL_ALREADY_REGISTERED'],
  ])('answers %i for %s', async (status, code) => {
    storeMock.acceptPortalInvite.mockResolvedValue({ ok: false, status, code, message: 'refused' });
    const { POST } = await import('@/app/api/portal/invite/accept/route');
    const response = await POST(post(url, { token, password: 'a-strong-password' }));
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ error: 'refused', code });
  });

  it.each([
    ['a short password', { token, password: 'short' }],
    ['a missing token', { password: 'a-strong-password' }],
    ['extra fields', { token, password: 'a-strong-password', email: 'attacker@example.com' }],
    ['malformed JSON', '{'],
  ])('rejects %s with 400 before the store', async (_label, body) => {
    const { POST } = await import('@/app/api/portal/invite/accept/route');
    const response = await POST(post(url, body));
    expect(response.status).toBe(400);
    expect(storeMock.acceptPortalInvite).not.toHaveBeenCalled();
  });

  it('is rate limited by IP with the auth limiter', async () => {
    authLimitMock.mockResolvedValue({ ...allowed, success: false, remaining: 0 });
    const { POST } = await import('@/app/api/portal/invite/accept/route');
    const response = await POST(post(url, { token, password: 'a-strong-password' }, { 'x-forwarded-for': '203.0.113.7' }));
    expect(response.status).toBe(429);
    expect(authLimitMock).toHaveBeenCalledWith('ip:203.0.113.7');
    expect(storeMock.acceptPortalInvite).not.toHaveBeenCalled();
  });

  // logServerEvent reduces an error to its name, so the error itself is safe to pass; the response must stay generic.
  it('never echoes the token when the store fails', async () => {
    storeMock.acceptPortalInvite.mockRejectedValue(new Error(`boom ${token}`));
    const { POST } = await import('@/app/api/portal/invite/accept/route');
    const response = await POST(post(url, { token, password: 'a-strong-password' }));
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain(token);
    expect(logMock).toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
  });
});
