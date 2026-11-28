import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { staffUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));

describe('agreements routes authorize by capability', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('GET asks for agreements:read and refuses without it', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { GET } = await import('@/app/api/workspace/agreements/route');

    const response = await GET(new NextRequest('http://localhost/api/workspace/agreements?type=agreements'));

    expect(requireCapabilityMock).toHaveBeenCalledWith('agreements:read');
    expect(response.status).toBe(401);
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('POST of a template asks for templates:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/agreements/route');

    const response = await POST(new NextRequest('http://localhost/api/workspace/agreements', {
      method: 'POST',
      body: JSON.stringify({ type: 'template', name: 'X', content: '<p></p>' }),
    }));

    expect(requireCapabilityMock).toHaveBeenCalledWith('templates:write');
    expect(response.status).toBe(401);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('POST sending an agreement asks for agreements:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/agreements/route');

    await POST(new NextRequest('http://localhost/api/workspace/agreements', {
      method: 'POST',
      body: JSON.stringify({ type: 'agreement', clientId: 'client-1', templateId: 'template-1' }),
    }));

    expect(requireCapabilityMock).toHaveBeenCalledWith('agreements:write');
  });

  it('POST with an unparseable body asks for the stricter templates:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/agreements/route');

    const response = await POST(new NextRequest('http://localhost/api/workspace/agreements', {
      method: 'POST',
      body: '{not json',
    }));

    expect(requireCapabilityMock).toHaveBeenCalledWith('templates:write');
    expect(response.status).toBe(401);
  });

  it('PUT of a template by id asks for templates:write', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { PUT } = await import('@/app/api/workspace/agreements/[id]/route');

    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/agreements/t-1', { method: 'PUT', body: JSON.stringify({ type: 'template' }) }),
      { params: Promise.resolve({ id: 't-1' }) },
    );

    expect(requireCapabilityMock).toHaveBeenCalledWith('templates:write');
    expect(response.status).toBe(401);
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it('DELETE asks for templates:write by default and agreements:write for agreements', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { DELETE } = await import('@/app/api/workspace/agreements/[id]/route');

    const templateResponse = await DELETE(
      new NextRequest('http://localhost/api/workspace/agreements/t-1', { method: 'DELETE' }),
      { params: Promise.resolve({ id: 't-1' }) },
    );
    expect(requireCapabilityMock).toHaveBeenLastCalledWith('templates:write');
    expect(templateResponse.status).toBe(401);

    await DELETE(
      new NextRequest('http://localhost/api/workspace/agreements/a-1?type=agreement', { method: 'DELETE' }),
      { params: Promise.resolve({ id: 'a-1' }) },
    );
    expect(requireCapabilityMock).toHaveBeenLastCalledWith('agreements:write');
    expect(dbMock.delete).not.toHaveBeenCalled();
  });

  it('a staff user with agreements:read reaches the handler', async () => {
    requireCapabilityMock.mockResolvedValue(staffUser);
    const { GET } = await import('@/app/api/workspace/agreements/[id]/route');

    dbMock.select.mockReturnValue({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }),
    });

    const response = await GET(
      new NextRequest('http://localhost/api/workspace/agreements/t-1?type=template'),
      { params: Promise.resolve({ id: 't-1' }) },
    );

    expect(requireCapabilityMock).toHaveBeenCalledWith('agreements:read');
    expect(response.status).toBe(404);
  });
});
