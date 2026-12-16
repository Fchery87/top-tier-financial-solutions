import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const sessionMock = vi.hoisted(() => ({ getPortalSessionUser: vi.fn() }));
const clientMock = vi.hoisted(() => ({ findPortalClientId: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/portal-session', () => sessionMock);
vi.mock('@/lib/portal/client', () => clientMock);

function agreementQuery(rows: unknown[]) {
  return { from: () => ({ where: () => ({ orderBy: () => ({ limit: () => Promise.resolve(rows) }) }) }) };
}
function disclosureQuery(rows: unknown[]) {
  return { from: () => ({ where: () => Promise.resolve(rows) }) };
}

const request = () => new NextRequest('http://localhost/api/portal/agreement');

describe('GET /api/portal/agreement', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sessionMock.getPortalSessionUser.mockResolvedValue({ id: 'user-1' });
  });

  it("resolves the client with the shared portal rule, the same client the cancel route acts on", async () => {
    clientMock.findPortalClientId.mockResolvedValue('client-oldest');
    const deadline = new Date(Date.now() + 86_400_000);
    dbMock.select
      .mockReturnValueOnce(agreementQuery([{ id: 'agr-1', status: 'signed', cancellation_deadline: deadline }]))
      .mockReturnValueOnce(disclosureQuery([]));
    const { GET } = await import('@/app/api/portal/agreement/route');

    const response = await GET(request());
    const body = await response.json();

    expect(clientMock.findPortalClientId).toHaveBeenCalledWith('user-1');
    expect(response.status).toBe(200);
    expect(body.agreement.id).toBe('agr-1');
    expect(body.agreement.cancellation_window).toBe('open');
  });

  it('returns no agreement for a portal user without a client record', async () => {
    clientMock.findPortalClientId.mockResolvedValue(null);
    const { GET } = await import('@/app/api/portal/agreement/route');

    const response = await GET(request());

    expect((await response.json()).agreement).toBeNull();
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('refuses without a portal session', async () => {
    sessionMock.getPortalSessionUser.mockResolvedValue(null);
    const { GET } = await import('@/app/api/portal/agreement/route');

    expect((await GET(request())).status).toBe(401);
    expect(clientMock.findPortalClientId).not.toHaveBeenCalled();
  });
});
