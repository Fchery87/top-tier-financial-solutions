// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const runMock = vi.hoisted(() => vi.fn());
const logMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/client-requests/run-reminders', () => ({ runClientReminders: runMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: logMock }));

function post(authorization?: string, method = 'POST') {
  return new NextRequest('http://localhost/api/cron/client-reminders', {
    method,
    headers: authorization ? { authorization } : {},
  });
}

describe('POST /api/cron/client-reminders', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('CRON_SECRET', 'cron-secret-for-tests');
    runMock.mockResolvedValue({ reminded: 2, escalated: 1, opened: 0, failed: 1, deferred: 3 });
  });

  it('rejects requests without the cron secret, with a wrong one, and when none is configured', async () => {
    const { POST } = await import('@/app/api/cron/client-reminders/route');
    expect((await POST(post())).status).toBe(401);
    expect((await POST(post('Bearer wrong'))).status).toBe(401);
    expect((await POST(post('Bearer cron-secret-for-tests-and-more'))).status).toBe(401);
    expect((await POST(post('cron-secret-for-tests'))).status).toBe(401);
    vi.stubEnv('CRON_SECRET', '');
    expect((await POST(post('Bearer '))).status).toBe(401);
    expect(runMock).not.toHaveBeenCalled();
  });

  it('runs the reminders and reports the counts', async () => {
    const { POST } = await import('@/app/api/cron/client-reminders/route');
    const response = await POST(post('Bearer cron-secret-for-tests'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, reminded: 2, escalated: 1, opened: 0, failed: 1, deferred: 3 });
    expect(runMock).toHaveBeenCalledWith(expect.any(Date));
  });

  it('accepts GET with the same guard, as Vercel Cron sends', async () => {
    const { GET } = await import('@/app/api/cron/client-reminders/route');
    expect((await GET(post(undefined, 'GET'))).status).toBe(401);
    expect((await GET(post('Bearer wrong', 'GET'))).status).toBe(401);
    const response = await GET(post('Bearer cron-secret-for-tests', 'GET'));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(expect.objectContaining({ success: true, deferred: 3 }));
  });

  it('allows the run long enough for its time budget', async () => {
    const route = await import('@/app/api/cron/client-reminders/route');
    expect(route.maxDuration).toBe(60);
  });

  it('returns 500 without leaking details when the run fails', async () => {
    runMock.mockRejectedValue(new Error('connection string leaked here'));
    const { POST } = await import('@/app/api/cron/client-reminders/route');
    const response = await POST(post('Bearer cron-secret-for-tests'));

    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain('leaked');
    expect(logMock).toHaveBeenCalledWith(expect.objectContaining({ level: 'error', event: 'cron.client_reminders.failed' }));
  });
});
