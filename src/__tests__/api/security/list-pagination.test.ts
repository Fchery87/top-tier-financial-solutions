// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const chainRef = vi.hoisted(() => ({ current: null as ReturnType<typeof queryChain> | null }));
const dbMock = vi.hoisted(() => ({ select: vi.fn(() => chainRef.current) }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
const loadNotesMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/client-workspace/loaders', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-workspace/loaders')>()),
  loadClientNotesFor: loadNotesMock,
}));
vi.mock('@/lib/client-display-identity', () => ({ decryptClientName: () => ({ fullName: 'Pat Doe' }) }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => <T>(handler: T) => handler }));

type Route = [string, (query: string) => Promise<Response>];

/** These routes read a count or total from the first row of their summary query. */
function withTotals(call: () => Promise<Response>): Promise<Response> {
  chainRef.current = queryChain([{ count: 0, total: 0 }]);
  return call();
}

const routes: Route[] = [
  ['clients', async (q) => (await import('@/app/api/workspace/clients/route')).GET(new NextRequest(`http://localhost/api/workspace/clients?${q}`))],
  ['agreements', async (q) => (await import('@/app/api/workspace/agreements/route')).GET(new NextRequest(`http://localhost/api/workspace/agreements?${q}`))],
  ['billing', async (q) => (await import('@/app/api/workspace/billing/route')).GET(new NextRequest(`http://localhost/api/workspace/billing?${q}`))],
  ['tasks', async (q) => (await import('@/app/api/workspace/tasks/route')).GET(new NextRequest(`http://localhost/api/workspace/tasks?${q}`))],
  ['leads', async (q) => withTotals(async () => (await import('@/app/api/workspace/leads/route')).GET(new NextRequest(`http://localhost/api/workspace/leads?${q}`)))],
  ['cases', async (q) => withTotals(async () => (await import('@/app/api/workspace/cases/route')).GET(new NextRequest(`http://localhost/api/workspace/cases?${q}`)))],
  ['messages', async (q) => withTotals(async () => (await import('@/app/api/workspace/messages/route')).GET(new NextRequest(`http://localhost/api/workspace/messages?${q}`)))],
];

function limitsUsed(): number[] {
  return (chainRef.current!.limit.mock.calls as unknown[][]).map((call) => call[0] as number);
}

describe('workspace list routes clamp pagination', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'admin-1', email: 'a@example.com', role: 'super_admin' });
    chainRef.current = queryChain([]);
  });

  it.each(routes)('%s clamps ?limit=999999 to 100', async (_name, call) => {
    await call('limit=999999');
    expect(limitsUsed()).toContain(100);
    expect(limitsUsed()).not.toContain(999999);
  });

  it.each(routes)('%s falls back to its default for ?limit=abc and never queries with NaN', async (_name, call) => {
    await call('limit=abc&page=abc');
    expect(limitsUsed().length).toBeGreaterThan(0);
    expect(limitsUsed().every((value) => Number.isInteger(value) && value >= 1 && value <= 100)).toBe(true);
    const offsets = (chainRef.current!.offset.mock.calls as unknown[][]).map((c) => c[0]);
    expect(offsets.every((value) => value === 0)).toBe(true);
  });

  it.each(routes)('%s clamps ?limit=0 and a negative page', async (_name, call) => {
    await call('limit=0&page=-4');
    expect(limitsUsed()).toContain(1);
    const offsets = (chainRef.current!.offset.mock.calls as unknown[][]).map((c) => c[0]);
    expect(offsets.every((value) => value === 0)).toBe(true);
  });
});

describe('GET /api/workspace/notes clamps pagination', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'admin-1', email: 'a@example.com', role: 'super_admin' });
    loadNotesMock.mockResolvedValue({ items: [], total: 0 });
  });

  const get = async (query: string) =>
    (await import('@/app/api/workspace/notes/route')).GET(new NextRequest(`http://localhost/api/workspace/notes?client_id=c1&${query}`));

  it('clamps ?limit=999999 to 100', async () => {
    await get('limit=999999');
    expect(loadNotesMock).toHaveBeenCalledWith('c1', { limit: 100, offset: 0 });
  });

  it('falls back to defaults for non-numeric values and clamps a negative page', async () => {
    await get('limit=abc&page=-4');
    expect(loadNotesMock).toHaveBeenCalledWith('c1', { limit: 20, offset: 0 });
  });
});
