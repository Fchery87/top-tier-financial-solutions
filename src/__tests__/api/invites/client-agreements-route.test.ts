// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const loadViewMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/capability-denial', () => ({ capabilityDeniedResponse: async (response: Response) => response }));
vi.mock('@/lib/client-agreements/agreements-view', () => ({ loadClientAgreementsView: loadViewMock }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));

const params = { params: Promise.resolve({ id: 'c-1' }) };
const request = () => new NextRequest('http://localhost/api/workspace/clients/c-1/agreements');

describe('GET /api/workspace/clients/[id]/agreements', () => {
  beforeEach(() => vi.resetAllMocks());

  it('requires agreements:read', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { GET } = await import('@/app/api/workspace/clients/[id]/agreements/route');
    expect((await GET(request(), params)).status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledWith('agreements:read');
  });

  it('returns agreements, templates and engagement fee terms in snake_case', async () => {
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 's@x.co', role: 'staff' });
    const at = new Date('2026-12-10T00:00:00.000Z');
    loadViewMock.mockResolvedValue({
      archived: false,
      agreements: [{ id: 'a-1', status: 'signed', templateName: 'CROA', templateVersion: '2.0', sentAt: at, signedAt: at, cancellationDeadline: at, cancellationWindow: 'closed', cancelledAt: null, expiresAt: at, createdAt: at }],
      templates: [{ id: 't-1', name: 'CROA', version: '2.0' }],
      engagements: [{ id: 'e-1', serviceType: 'credit_restoration', feeTerms: 'locked', feeTermsAgreementId: 'a-1' }],
    });
    const { GET } = await import('@/app/api/workspace/clients/[id]/agreements/route');
    const response = await GET(request(), params);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      archived: false,
      agreements: [{
        id: 'a-1', status: 'signed', template_name: 'CROA', template_version: '2.0', sent_at: at.toISOString(), signed_at: at.toISOString(),
        cancellation_deadline: at.toISOString(), cancellation_window: 'closed', cancelled_at: null, expires_at: at.toISOString(), created_at: at.toISOString(),
      }],
      templates: [{ id: 't-1', name: 'CROA', version: '2.0' }],
      engagements: [{ id: 'e-1', service_type: 'credit_restoration', fee_terms: 'locked', fee_terms_agreement_id: 'a-1' }],
    });
  });

  it('404s an unknown client and hides internal errors', async () => {
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 's@x.co', role: 'staff' });
    loadViewMock.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('select * from secret'));
    const { GET } = await import('@/app/api/workspace/clients/[id]/agreements/route');
    expect((await GET(request(), params)).status).toBe(404);
    const failed = await GET(request(), params);
    expect(failed.status).toBe(500);
    expect(JSON.stringify(await failed.json())).not.toContain('secret');
  });
});
