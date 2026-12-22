import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const setSetting = vi.hoisted(() => vi.fn());
const log = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: { select: () => { throw new Error('insert failed, params: Example Bank'); } } }));
vi.mock('@/lib/settings-service', () => ({ setSetting, getSetting: vi.fn(), clearSettingsCache: vi.fn() }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: log }));
vi.mock('@/lib/cron-auth', () => ({ isAuthorizedCronRequest: () => true }));

beforeEach(() => vi.clearAllMocks());

describe('a failed dispute escalation run', () => {
  it('stores no error text for the automation screen to show, and logs the event', async () => {
    const { GET } = await import('@/app/api/cron/dispute-escalations/route');

    const response = await GET(new NextRequest('http://localhost/api/cron/dispute-escalations'));

    expect(response.status).toBe(500);
    expect(setSetting).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(setSetting.mock.calls)).not.toContain('Example Bank');
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ level: 'error', event: 'server.app.api.cron.dispute.escalations.error' }));
  });
});
