import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/r2-storage', () => ({ uploadToR2: vi.fn(), getSignedDownloadUrl: vi.fn(), deleteFromR2: vi.fn() }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));

describe('message routes authorize by capability', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(null);
  });

  it('GET messages asks for messages:read', async () => {
    const { GET } = await import('@/app/api/workspace/messages/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/messages'));
    expect(requireCapabilityMock).toHaveBeenCalledWith('messages:read');
    expect(response.status).toBe(401);
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('POST messages asks for messages:write', async () => {
    const { POST } = await import('@/app/api/workspace/messages/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/messages', { method: 'POST', body: '{}' }));
    expect(requireCapabilityMock).toHaveBeenCalledWith('messages:write');
    expect(response.status).toBe(401);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('GET attachments asks for messages:read', async () => {
    const { GET } = await import('@/app/api/workspace/messages/attachments/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/messages/attachments?id=a-1'));
    expect(requireCapabilityMock).toHaveBeenCalledWith('messages:read');
    expect(response.status).toBe(401);
  });

  it('DELETE attachments asks for messages:write', async () => {
    const { DELETE } = await import('@/app/api/workspace/messages/attachments/route');
    const response = await DELETE(new NextRequest('http://localhost/api/workspace/messages/attachments?id=a-1', { method: 'DELETE' }));
    expect(requireCapabilityMock).toHaveBeenCalledWith('messages:write');
    expect(response.status).toBe(401);
  });
});
