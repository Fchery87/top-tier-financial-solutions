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

type CronHandler = (request: NextRequest) => Promise<Response>;

const routes: Array<[string, () => Promise<{ GET: CronHandler; POST: CronHandler }>]> = [
  ['client-reminders', () => import('@/app/api/cron/client-reminders/route')],
  ['dispute-escalations', () => import('@/app/api/cron/dispute-escalations/route')],
  ['nudge-stalled-clients', () => import('@/app/api/cron/nudge-stalled-clients/route')],
];

const request = (name: string, authorization?: string, method: 'GET' | 'POST' = 'POST') => new NextRequest(`http://localhost/api/cron/${name}`, {
  method,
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
    for (const name of names) {
      const source = readFileSync(path.join(CRON_DIR, name, 'route.ts'), 'utf8');
      expect(source, name).toContain("from '@/lib/cron-auth'");
      expect(source, name).toContain('isAuthorizedCronRequest(request)');
      expect(source, name).not.toMatch(/authHeader !== `Bearer/);
    }
    expect(names.sort()).toEqual(routes.map(([name]) => name).sort());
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

  it.each(routes)('%s exports a GET handler (Vercel Cron) that answers 401 for an invalid CRON_SECRET', async (name, load) => {
    const { GET } = await load();
    expect(typeof GET).toBe('function');
    for (const header of [undefined, 'Bearer wrong-secret', 'cron-secret-123']) {
      expect((await GET(request(name, header, 'GET'))).status).toBe(401);
    }
    expect(work.runClientReminders).not.toHaveBeenCalled();
    expect(work.runDisputeEscalationAutomation).not.toHaveBeenCalled();
    expect(work.select).not.toHaveBeenCalled();
  });

  it.each(routes)('%s runs on GET with a valid CRON_SECRET and answers 200 (never 405)', async (name, load) => {
    work.select.mockReturnValue({ from: vi.fn(async () => []) });
    const { GET } = await load();
    const response = await GET(request(name, 'Bearer cron-secret-123', 'GET'));
    expect(response.status).toBe(200);
  });
});

describe('vercel.json schedules every cron route', () => {
  it('has a cron entry for each /api/cron route', () => {
    const config = JSON.parse(readFileSync(path.join(process.cwd(), 'vercel.json'), 'utf8')) as { crons?: Array<{ path: string; schedule: string }> };
    const scheduled = (config.crons ?? []).map((cron) => cron.path).sort();
    expect(scheduled).toEqual(routes.map(([name]) => `/api/cron/${name}`).sort());
    for (const cron of config.crons ?? []) {
      expect(cron.schedule).toMatch(/^\S+ \S+ \S+ \S+ \S+$/);
    }
  });
});
