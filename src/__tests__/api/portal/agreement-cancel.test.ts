// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const sessionMock = vi.hoisted(() => vi.fn());
const portalClientMock = vi.hoisted(() => vi.fn());
const cancelMock = vi.hoisted(() => vi.fn());
const hooksMock = vi.hoisted(() => ({ onAgreementCancelled: vi.fn() }));

vi.mock('@/lib/portal-session', () => ({ getPortalSessionUser: sessionMock }));
vi.mock('@/lib/portal/client', () => ({ findPortalClientId: portalClientMock }));
vi.mock('@/lib/client-agreements/cancel-store', () => ({ cancelAgreementByClient: cancelMock, CLIENT_CANCELLATION_CLOSURE_REASON: 'cancelled_by_client' }));
vi.mock('@/lib/client-requests/hooks', () => hooksMock);
vi.mock('@/lib/rate-limit', () => ({ sensitiveLimiter: {} }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => <T>(handler: T) => handler }));

function cancelRequest(body: unknown) {
  return new NextRequest('http://localhost/api/portal/agreement/cancel', {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('POST /api/portal/agreement/cancel', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sessionMock.mockResolvedValue({ id: 'user-1' });
    portalClientMock.mockResolvedValue('client-1');
  });

  it('cancels the signed agreement inside the window and closes the engagement as cancelled_by_client', async () => {
    const cancelledAt = new Date('2026-12-15T10:00:00.000Z');
    cancelMock.mockResolvedValue({ result: 'cancelled', cancelledAt, closedEngagementIds: ['eng-1'] });
    const { POST } = await import('@/app/api/portal/agreement/cancel/route');

    const response = await POST(cancelRequest({ agreement_id: 'agr-1' }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'cancelled',
      cancelled_at: cancelledAt.toISOString(),
      closure_reason: 'cancelled_by_client',
      closed_engagement_count: 1,
    });
    expect(portalClientMock).toHaveBeenCalledWith('user-1');
    expect(cancelMock).toHaveBeenCalledWith({ clientId: 'client-1', agreementId: 'agr-1', actorUserId: 'user-1', now: expect.any(Date) });
    expect(hooksMock.onAgreementCancelled).toHaveBeenCalledWith('client-1', cancelledAt);
  });

  it.each([
    ['window_closed', /3-business-day/],
    ['not_signed', /not been signed/],
    ['already_cancelled', /already cancelled/],
  ])('returns 409 when the store refuses (%s)', async (reason, message) => {
    cancelMock.mockResolvedValue({ result: 'refused', reason });
    const { POST } = await import('@/app/api/portal/agreement/cancel/route');

    const response = await POST(cancelRequest({ agreement_id: 'agr-1' }));
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toMatchObject({ code: reason });
    expect(body.error).toMatch(message);
    expect(hooksMock.onAgreementCancelled).not.toHaveBeenCalled();
  });

  it("answers 404 for an agreement that is not this client's, without revealing whether it exists", async () => {
    cancelMock.mockResolvedValue({ result: 'not_found' });
    const { POST } = await import('@/app/api/portal/agreement/cancel/route');

    const response = await POST(cancelRequest({ agreement_id: 'someone-elses' }));

    expect(response.status).toBe(404);
    expect(cancelMock).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'client-1' }));
  });

  it('refuses without a portal session', async () => {
    sessionMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/portal/agreement/cancel/route');

    const response = await POST(cancelRequest({ agreement_id: 'agr-1' }));

    expect(response.status).toBe(401);
    expect(cancelMock).not.toHaveBeenCalled();
  });

  it('refuses a user with no client record', async () => {
    portalClientMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/portal/agreement/cancel/route');

    const response = await POST(cancelRequest({ agreement_id: 'agr-1' }));

    expect(response.status).toBe(404);
    expect(cancelMock).not.toHaveBeenCalled();
  });

  it.each([
    ['malformed JSON', '{'],
    ['a missing agreement id', {}],
    ['extra fields', { agreement_id: 'agr-1', client_id: 'client-2' }],
    ['an over-long id', { agreement_id: 'x'.repeat(200) }],
  ])('returns 400 for %s', async (_label, body) => {
    const { POST } = await import('@/app/api/portal/agreement/cancel/route');

    const response = await POST(cancelRequest(body));

    expect(response.status).toBe(400);
    expect(cancelMock).not.toHaveBeenCalled();
  });

  it('returns a generic 500 when the store fails', async () => {
    cancelMock.mockRejectedValue(new Error('relation "x" does not exist'));
    const { POST } = await import('@/app/api/portal/agreement/cancel/route');

    const response = await POST(cancelRequest({ agreement_id: 'agr-1' }));
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(JSON.stringify(body)).not.toContain('relation');
  });
});
