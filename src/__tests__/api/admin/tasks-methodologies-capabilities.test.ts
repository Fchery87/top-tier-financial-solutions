import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));

describe('tasks and methodologies authorize by capability', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(null);
  });

  it('GET tasks asks for tasks:read', async () => {
    const { GET } = await import('@/app/api/workspace/tasks/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/tasks'));
    expect(requireCapabilityMock).toHaveBeenCalledWith('tasks:read');
    expect([401, 403]).toContain(response.status);
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('POST tasks asks for tasks:write and refuses before writing', async () => {
    const { POST } = await import('@/app/api/workspace/tasks/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/tasks', { method: 'POST', body: '{}' }));
    expect(requireCapabilityMock).toHaveBeenCalledWith('tasks:write');
    expect([401, 403]).toContain(response.status);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('POST tasks lets a granted user reach the handler and records their id', async () => {
    requireCapabilityMock.mockResolvedValue(adminUser);
    const values = vi.fn().mockResolvedValue(undefined);
    dbMock.insert.mockReturnValue({ values });
    const { POST } = await import('@/app/api/workspace/tasks/route');
    const response = await POST(
      new NextRequest('http://localhost/api/workspace/tasks', { method: 'POST', body: JSON.stringify({ title: 'Call client' }) }),
    );
    expect(response.status).toBe(201);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ createdById: adminUser.id }));
  });

  it('GET methodologies asks for disputes:read', async () => {
    const { GET } = await import('@/app/api/workspace/disputes/methodologies/route');
    const response = await GET(new Request('http://localhost/api/workspace/disputes/methodologies'));
    expect(requireCapabilityMock).toHaveBeenCalledWith('disputes:read');
    expect(response.status).toBe(401);
  });

  it('GET methodologies serves a granted user', async () => {
    requireCapabilityMock.mockResolvedValue(adminUser);
    const { GET } = await import('@/app/api/workspace/disputes/methodologies/route');
    const response = await GET(new Request('http://localhost/api/workspace/disputes/methodologies'));
    expect(response.status).toBe(200);
  });
});
