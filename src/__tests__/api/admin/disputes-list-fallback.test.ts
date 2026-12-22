import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const select = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: { select } }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: async () => ({ id: 'staff-1', email: 'staff@example.com' }) }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => (handler: unknown) => handler }));

describe('GET /api/workspace/disputes without the newer columns', () => {
  it('still says who each letter is addressed to', async () => {
    const query = (result: Promise<unknown[]>) => ({ from: () => ({ leftJoin: () => result }) });
    const missing = Promise.reject(Object.assign(new Error('column does not exist'), { code: '42703' }));
    missing.catch(() => {});
    // The fallback returns only the columns it projects, as the database does.
    select
      .mockReturnValueOnce(query(missing))
      .mockImplementationOnce((projection: { dispute: Record<string, unknown> }) => {
        const stored: Record<string, unknown> = { id: 'dispute-1', clientId: 'client-1', bureau: 'experian', escalationPath: 'collector' };
        const dispute = Object.fromEntries(Object.keys(projection.dispute).map((key) => [key, stored[key] ?? null]));
        return query(Promise.resolve([{ dispute, client: null }]));
      });

    const { GET } = await import('@/app/api/workspace/disputes/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/disputes'));

    expect(response.status).toBe(200);
    expect((await response.json()).disputes[0].target_recipient).toBe('collector');
  });
});
