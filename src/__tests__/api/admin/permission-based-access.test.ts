import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
}));

const requireCapabilityMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({
  db: dbMock,
}));

vi.mock('@/lib/admin-session', () => ({
  requireCapability: requireCapabilityMock,
}));

vi.mock('next/headers', () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

describe('permission-based admin access', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('allows a non-super-admin with task read permission to list admin tasks', async () => {
    requireCapabilityMock.mockResolvedValue(adminUser);
    dbMock.select
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    offset: vi.fn().mockResolvedValue([]),
                  }),
                }),
              }),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: 0 }]) }) });

    const { GET } = await import('@/app/api/workspace/tasks/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/tasks'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.items).toEqual([]);
    expect(body.total).toBe(0);
  }, 30000);

  it('returns forbidden for an authenticated user without the task read permission', async () => {
    requireCapabilityMock.mockResolvedValue(null);

    const { GET } = await import('@/app/api/workspace/tasks/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/tasks'));
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body.error).toBe('Forbidden');
  }, 30000);
});
