import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const work = vi.hoisted(() => ({ select: vi.fn(), triggerAutomation: vi.fn() }));

vi.mock('@/db/client', () => ({ db: { select: work.select } }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
vi.mock('@/lib/email-service', () => ({ triggerAutomation: work.triggerAutomation }));
vi.mock('@/lib/cron-auth', () => ({ isAuthorizedCronRequest: () => true }));
vi.mock('@/lib/client-display-identity', () => ({
  decryptClientName: () => ({ fullName: 'A B', firstName: 'A' }),
}));

const longAgo = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
const task = (clientId: string) => ({
  clientId,
  status: 'todo',
  visibleToClient: true,
  isBlocking: true,
  createdAt: longAgo,
  dueDate: null,
  title: 'Upload ID',
});
const clientRow = (id: string) => ({ id, firstName: 'a', lastName: 'b', email: `${id}@example.test` });

function queueSelects(recentlyNudgedClientIds: string[]) {
  work.select
    .mockReturnValueOnce({ from: vi.fn(async () => [task('c1'), task('c2')]) })
    .mockReturnValueOnce({ from: () => ({ where: async () => [clientRow('c1'), clientRow('c2')] }) })
    .mockReturnValueOnce({ from: () => ({ where: async () => recentlyNudgedClientIds.map((clientId) => ({ clientId })) }) });
}

describe('GET /api/cron/nudge-stalled-clients idempotency', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    work.triggerAutomation.mockResolvedValue(1);
  });

  it('nudges every stalled client when none was nudged in the cooldown window', async () => {
    queueSelects([]);
    const { GET } = await import('@/app/api/cron/nudge-stalled-clients/route');
    const response = await GET(new NextRequest('http://localhost/api/cron/nudge-stalled-clients'));
    expect((await response.json()).nudged_clients).toBe(2);
  });

  it('skips a client already sent a progress report within the cooldown window', async () => {
    queueSelects(['c1']);
    const { GET } = await import('@/app/api/cron/nudge-stalled-clients/route');
    const response = await GET(new NextRequest('http://localhost/api/cron/nudge-stalled-clients'));
    expect((await response.json()).nudged_clients).toBe(1);
    expect(work.triggerAutomation).toHaveBeenCalledTimes(1);
    expect(work.triggerAutomation.mock.calls[0][1]).toBe('c2');
  });
});
