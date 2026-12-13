// @vitest-environment node
import { readdirSync, readFileSync, existsSync } from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const work = vi.hoisted(() => ({
  runClientReminders: vi.fn(async () => ({})),
  runDisputeEscalationAutomation: vi.fn(async () => ({})),
  select: vi.fn(),
}));

vi.mock('@/db/client', () => ({ db: { select: work.select } }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
vi.mock('@/lib/email-service', () => ({ triggerAutomation: vi.fn() }));
vi.mock('@/lib/client-requests/run-reminders', () => ({ runClientReminders: work.runClientReminders }));
vi.mock('@/lib/dispute-escalation-runner', () => ({
  runDisputeEscalationAutomation: work.runDisputeEscalationAutomation,
  writeDisputeEscalationFailure: vi.fn(),
}));

const CRON_DIR = path.join(process.cwd(), 'src', 'app', 'api', 'cron');
// Retired with the newsletter by ticket 05 (public CMS removal); not hardened here.
const RETIRING = new Set(['purge-stale-subscribers']);

const routes: Array<[string, () => Promise<{ POST: (request: NextRequest) => Promise<Response> }>]> = [
  ['client-reminders', () => import('@/app/api/cron/client-reminders/route')],
  ['dispute-escalations', () => import('@/app/api/cron/dispute-escalations/route')],
  ['nudge-stalled-clients', () => import('@/app/api/cron/nudge-stalled-clients/route')],
];

const request = (name: string, authorization?: string) => new NextRequest(`http://localhost/api/cron/${name}`, {
  method: 'POST',
  headers: authorization ? { authorization } : {},
});

describe('cron routes authenticate with the shared constant-time check', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('CRON_SECRET', 'cron-secret-123');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('every cron route uses isAuthorizedCronRequest from src/lib/cron-auth.ts', () => {
    const names = readdirSync(CRON_DIR).filter((name) => existsSync(path.join(CRON_DIR, name, 'route.ts')));
    for (const name of names.filter((n) => !RETIRING.has(n))) {
      const source = readFileSync(path.join(CRON_DIR, name, 'route.ts'), 'utf8');
      expect(source, name).toContain("from '@/lib/cron-auth'");
      expect(source, name).toContain('isAuthorizedCronRequest(request)');
      expect(source, name).not.toMatch(/authHeader !== `Bearer/);
    }
    expect(names.filter((n) => !RETIRING.has(n)).sort()).toEqual(routes.map(([name]) => name).sort());
  });

  it.each(routes)('%s answers 401 for a missing or wrong secret without doing work', async (name, load) => {
    const { POST } = await load();
    for (const header of [undefined, 'Bearer cron-secret-124', 'Bearer cron-secret-1234', 'cron-secret-123']) {
      expect((await POST(request(name, header))).status).toBe(401);
    }
    expect(work.runClientReminders).not.toHaveBeenCalled();
    expect(work.runDisputeEscalationAutomation).not.toHaveBeenCalled();
    expect(work.select).not.toHaveBeenCalled();
  });

  it.each(routes)('%s answers 401 when no secret is configured', async (name, load) => {
    vi.stubEnv('CRON_SECRET', '');
    const { POST } = await load();
    expect((await POST(request(name, 'Bearer '))).status).toBe(401);
  });
});
