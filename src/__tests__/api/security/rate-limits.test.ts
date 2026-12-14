// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const sensitiveLimit = vi.hoisted(() => vi.fn());
const uploadLimit = vi.hoisted(() => vi.fn());
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const getSessionMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: {} }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: getSessionMock } } }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  sensitiveLimiter: { limit: sensitiveLimit },
  uploadLimiter: { limit: uploadLimit },
}));

const exhausted = { success: false, limit: 10, remaining: 0, reset: 1_800_000_000 };
const context = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });
const post = (path: string) => new NextRequest(`http://localhost${path}`, {
  method: 'POST',
  headers: { 'x-forwarded-for': '203.0.113.9' },
});

type Case = [string, 'sensitive' | 'upload', () => Promise<Response>];

const cases: Case[] = [
  ['disputes/generate-letter', 'sensitive', async () => (await import('@/app/api/workspace/disputes/generate-letter/route')).POST(post('/api/workspace/disputes/generate-letter'))],
  ['disputes/[id]/letter/rewrite', 'sensitive', async () => (await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route')).POST(post('/api/workspace/disputes/d1/letter/rewrite'), context({ id: 'd1' }))],
  ['settings/llm/test', 'sensitive', async () => (await import('@/app/api/workspace/settings/llm/test/route')).POST(post('/api/workspace/settings/llm/test'))],
  ['credit-reports/[id]/parse', 'sensitive', async () => (await import('@/app/api/workspace/credit-reports/[id]/parse/route')).POST(post('/api/workspace/credit-reports/r1/parse'), context({ id: 'r1' }))],
  ['portal/bank-authorization', 'sensitive', async () => (await import('@/app/api/portal/bank-authorization/route')).POST(post('/api/portal/bank-authorization'))],
  ['payments/collect', 'sensitive', async () => (await import('@/app/api/workspace/clients/[id]/payments/collect/route')).POST(post('/api/workspace/clients/c1/payments/collect'), context({ id: 'c1' }))],
  ['payments/attempts/[attemptId]/draft', 'sensitive', async () => (await import('@/app/api/workspace/clients/[id]/payments/attempts/[attemptId]/draft/route')).POST(post('/api/workspace/clients/c1/payments/attempts/a1/draft'), context({ id: 'c1', attemptId: 'a1' }))],
  ['clients/[id]/documents', 'upload', async () => (await import('@/app/api/workspace/clients/[id]/documents/route')).POST(post('/api/workspace/clients/c1/documents'), context({ id: 'c1' }))],
  ['clients/[id]/deletion-charges/letter', 'upload', async () => (await import('@/app/api/workspace/clients/[id]/deletion-charges/letter/route')).POST(post('/api/workspace/clients/c1/deletion-charges/letter'), context({ id: 'c1' }))],
];

describe('rate limits on sensitive and upload routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sensitiveLimit.mockResolvedValue(exhausted);
    uploadLimit.mockResolvedValue(exhausted);
  });

  it.each(cases)('%s answers 429 from the %s limiter before any auth or work', async (_name, limiter, call) => {
    const response = await call();
    expect(response.status).toBe(429);
    expect(limiter === 'sensitive' ? sensitiveLimit : uploadLimit).toHaveBeenCalledWith('ip:203.0.113.9');
    expect(requireCapabilityMock).not.toHaveBeenCalled();
    expect(getSessionMock).not.toHaveBeenCalled();
  });
});
