import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const sessionMock = vi.hoisted(() => ({ getPortalSessionUser: vi.fn() }));
const clientMock = vi.hoisted(() => ({ findPortalClientId: vi.fn() }));
const openCancellationMock = vi.hoisted(() => ({ findOpenCancellation: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/portal-session', () => sessionMock);
vi.mock('@/lib/portal/client', () => clientMock);
vi.mock('@/lib/client-agreements/open-cancellation', () => openCancellationMock);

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
    openCancellationMock.findOpenCancellation.mockResolvedValue(null);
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

  it('shows the effective deadline with its zone for a signed agreement, later than an old stored one', async () => {
    clientMock.findPortalClientId.mockResolvedValue('client-1');
    // Signed Thursday before Memorial Day under the old rule: stored Tuesday 16:00 UTC; the end is Thursday (Samoa time): Guam is already Friday at signing.
    dbMock.select
      .mockReturnValueOnce(agreementQuery([{
        id: 'agr-1', status: 'signed', signed_at: new Date('2026-05-21T16:00:00.000Z'), cancellation_deadline: new Date('2026-05-26T16:00:00.000Z'),
      }]))
      .mockReturnValueOnce(disclosureQuery([]));
    const { GET } = await import('@/app/api/portal/agreement/route');

    const body = await (await GET(request())).json();

    expect(body.agreement.cancellation_deadline).toBe('2026-05-29T10:59:59.999Z');
    expect(body.agreement.cancellation_deadline_label).toBe('Thursday, May 28, 2026 at 11:59 PM SST (6:59 AM ET the next day)');
  });

  it('reports a signed agreement still inside its window even when the newest agreement is pending', async () => {
    clientMock.findPortalClientId.mockResolvedValue('client-1');
    dbMock.select
      .mockReturnValueOnce(agreementQuery([{ id: 'agr-2', status: 'pending', signed_at: null, cancellation_deadline: null }]))
      .mockReturnValueOnce(disclosureQuery([]));
    const open = { id: 'agr-1', signed_at: '2026-12-14T15:00:00.000Z', cancellation_deadline: '2026-12-18T09:59:59.999Z', cancellation_deadline_label: 'x' };
    openCancellationMock.findOpenCancellation.mockResolvedValue(open);
    const { GET } = await import('@/app/api/portal/agreement/route');

    const body = await (await GET(request())).json();

    expect(body.agreement.id).toBe('agr-2');
    expect(body.open_cancellation).toEqual(open);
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
