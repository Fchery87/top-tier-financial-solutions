// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbMock = vi.hoisted(() => ({ insert: vi.fn() }));
const logMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: logMock }));

const input = { to: 'pat@example.com', kind: 'portal' as const, link: 'https://crm.example.com/invite/portal#tok', expiresAt: new Date('2026-12-21T00:00:00.000Z'), clientId: 'c-1' };

describe('sendInviteEmail', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('RESEND_API_KEY', '');
    vi.stubEnv('SENDGRID_API_KEY', '');
    vi.stubEnv('SMTP_HOST', '');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  it('reports delivered when the provider accepted the message but the log write failed', async () => {
    dbMock.insert.mockReturnValue({ values: () => Promise.reject(new Error('db down')) });
    const { sendInviteEmail } = await import('@/lib/invites/invite-email');

    await expect(sendInviteEmail(input)).resolves.toBe(true);

    expect(logMock).toHaveBeenCalledWith(expect.objectContaining({ event: 'email.send_log.write_failed', level: 'error' }));
    expect(JSON.stringify(logMock.mock.calls[0][0])).not.toContain('pat@example.com');
    expect(JSON.stringify(logMock.mock.calls[0][0])).not.toContain('#tok');
  });

  it('reports not delivered when the provider itself fails', async () => {
    vi.stubEnv('RESEND_API_KEY', 'test-key');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: 'rejected' }), { status: 422 })));
    dbMock.insert.mockReturnValue({ values: () => Promise.resolve() });
    const { sendInviteEmail } = await import('@/lib/invites/invite-email');

    await expect(sendInviteEmail(input)).resolves.toBe(false);
    vi.unstubAllGlobals();
  });
});
