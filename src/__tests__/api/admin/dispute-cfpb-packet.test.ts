import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const buildPacketMock = vi.hoisted(() => vi.fn());
const logServerEventMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/cfpb-packets/store', () => ({ buildCfpbPacket: buildPacketMock, CfpbPacketRefusedError: class CfpbPacketRefusedError extends Error { constructor(readonly code: string, message: string, readonly reason?: string) { super(message); } } }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: logServerEventMock }));

describe('CFPB complaint packet routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
  });

  it('returns a structured 409 when the predecessor is not eligible', async () => {
    const { CfpbPacketRefusedError } = await import('@/lib/cfpb-packets/store');
    buildPacketMock.mockRejectedValue(new CfpbPacketRefusedError('CFPB_NOT_ELIGIBLE', 'Wait for the CRA response.', 'still_pending'));
    const { POST } = await import('@/app/api/workspace/disputes/[id]/cfpb-packet/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/d/cfpb-packet'), { params: Promise.resolve({ id: 'd' }) });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: 'CFPB_NOT_ELIGIBLE', reason: 'still_pending' });
  });

  it('returns JSON packet content for eligible staff', async () => {
    buildPacketMock.mockResolvedValue({ packet: { narrative: 'portal narrative', timeline: [], findings: [] }, pdf: new Uint8Array([37, 80, 68, 70, 45]) });
    const { POST } = await import('@/app/api/workspace/disputes/[id]/cfpb-packet/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/d/cfpb-packet'), { params: Promise.resolve({ id: 'd' }) });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ packet: { narrative: 'portal narrative' } });
  });

  it('returns a PDF bundle with no-store headers', async () => {
    buildPacketMock.mockResolvedValue({ packet: { narrative: 'portal narrative', timeline: [], findings: [] }, pdf: new Uint8Array([37, 80, 68, 70, 45]) });
    const { GET } = await import('@/app/api/workspace/disputes/[id]/cfpb-packet/pdf/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/disputes/d/cfpb-packet/pdf'), { params: Promise.resolve({ id: 'd' }) });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(Buffer.from(await response.arrayBuffer()).toString('ascii')).toBe('%PDF-');
  });
});
