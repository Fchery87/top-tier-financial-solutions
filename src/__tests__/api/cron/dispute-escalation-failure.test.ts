import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const upsertJsonSetting = vi.hoisted(() => vi.fn());
const log = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: { select: () => { throw new Error('insert failed, params: Example Bank'); } } }));
vi.mock('@/lib/settings-service', () => ({ upsertJsonSetting }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: log }));
vi.mock('@/lib/cron-auth', () => ({ isAuthorizedCronRequest: () => true }));

beforeEach(() => vi.clearAllMocks());

describe('a failed dispute escalation run', () => {
  it('stores no error text for the automation screen to show, and logs the event', async () => {
    const { GET } = await import('@/app/api/cron/dispute-escalations/route');

    const response = await GET(new NextRequest('http://localhost/api/cron/dispute-escalations'));

    expect(response.status).toBe(500);
    expect(upsertJsonSetting).toHaveBeenCalledTimes(1);
    expect(upsertJsonSetting.mock.calls[0][1]).not.toHaveProperty('error', expect.stringContaining('Example Bank'));
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ level: 'error', event: 'server.app.api.cron.dispute.escalations.error' }));
  });

  it.each(['ture', '', 'dry'])('refuses dry_run=%s rather than running live', async (value) => {
    const { GET } = await import('@/app/api/cron/dispute-escalations/route');

    const response = await GET(new NextRequest(`http://localhost/api/cron/dispute-escalations?dry_run=${value}`));

    expect(response.status).toBe(400);
    expect(upsertJsonSetting).not.toHaveBeenCalled();
  });
});
