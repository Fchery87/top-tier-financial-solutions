import { beforeEach, describe, expect, it, vi } from 'vitest';

const sessionMock = vi.hoisted(() => ({ requireCapability: vi.fn() }));
const printMock = vi.hoisted(() => ({ openDraftReveal: vi.fn(), loadDraftPrintData: vi.fn() }));
vi.mock('@/lib/admin-session', () => sessionMock);
vi.mock('@/lib/capability-denial', () => ({ capabilityDeniedResponse: (res: Response) => res }));
vi.mock('@/lib/payments/draft-print', () => printMock);

import { GET, POST } from '@/app/api/workspace/clients/[id]/payments/attempts/[attemptId]/draft/route';

const ctx = { params: Promise.resolve({ id: 'c1', attemptId: 'att-1' }) };
const req = (method: string) => new Request('http://x', { method }) as never;

describe('draft print routes', () => {
  beforeEach(() => vi.resetAllMocks());

  it('requires payments:reveal_bank_details on both verbs', async () => {
    sessionMock.requireCapability.mockResolvedValue(null);
    expect((await POST(req('POST'), ctx)).status).toBe(403);
    expect((await GET(req('GET'), ctx)).status).toBe(403);
    expect(sessionMock.requireCapability).toHaveBeenCalledWith('payments:reveal_bank_details');
  });

  it('returns the print page uncached and never indexable', async () => {
    sessionMock.requireCapability.mockResolvedValue({ id: 'u1', email: 'admin@example.com', role: 'admin' });
    printMock.loadDraftPrintData.mockResolvedValue({ result: 'ok', data: { payeeName: 'P', signerName: 'S', routingNumber: '021000021', accountNumber: '123456789', amountCents: 100, invoiceNumber: 'INV', attemptId: 'att-1', printedBy: 'admin@example.com', printedAt: new Date() } });
    const res = await GET(req('GET'), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('x-robots-tag')).toContain('noindex');
  });

  it('maps a refusal to 409', async () => {
    sessionMock.requireCapability.mockResolvedValue({ id: 'u1', email: 'a@b.c', role: 'admin' });
    printMock.loadDraftPrintData.mockResolvedValue({ result: 'refused', code: 'REVEAL_NOT_OPEN', reason: 'Open the print file again' });
    expect((await GET(req('GET'), ctx)).status).toBe(409);
  });
});
