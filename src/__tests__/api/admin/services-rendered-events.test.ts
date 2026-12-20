import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { READY_GATE_FACTS, gateRecordsFor } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
  transaction: vi.fn(),
}));

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const syncMock = vi.hoisted(() => vi.fn());
const notActiveMock = vi.hoisted(() => vi.fn());
const recordMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/compliance-gate-sync', () => ({
  syncComplianceGate: syncMock,
}));

vi.mock('@/db/client', () => ({
  db: dbMock,
}));

vi.mock('@/lib/engagement-active', () => ({ engagementNotActiveResponse: notActiveMock }));
vi.mock('@/lib/disputes/first-dispute-package', () => ({ recordFirstDisputePackage: recordMock }));

/** The route's lookup of the engagement the event is recorded for. */
const engagementRow = (clientId = 'client-1') => ({
  from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ clientId }]) }) }),
});

vi.mock('@/lib/admin-session', () => ({
  requireCapability: requireCapabilityMock,
}));

describe('POST /api/workspace/services-rendered-events', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 'staff@example.com', role: 'staff' });
    notActiveMock.mockResolvedValue(null);
    dbMock.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(dbMock));
  });

  it('records First Dispute Package Submitted from a submitted dispute package', async () => {
    const { POST } = await import('@/app/api/workspace/services-rendered-events/route');
    const created = [{
      id: 'event-1',
      clientId: 'client-1',
      serviceEngagementId: 'engagement-1',
      eventType: 'first_dispute_package_submitted',
      sourceDisputeId: 'dispute-1',
      occurredAt: new Date('2026-01-01T00:00:00.000Z'),
      recordedById: 'admin-1',
      notes: 'Certified mail package accepted',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    }];

    dbMock.select
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'dispute-1',
              clientId: 'client-1',
              status: 'sent',
              sentAt: new Date('2026-01-01T00:00:00.000Z'),
              submissionMethod: 'certified_mail',
            }]),
          }),
        }),
      })
      .mockReturnValueOnce(engagementRow());
    syncMock.mockResolvedValue(gateRecordsFor());
    recordMock.mockResolvedValue({ kind: 'created', event: created[0] });

    const response = await POST(new NextRequest('http://localhost/api/workspace/services-rendered-events', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1',
        service_engagement_id: 'engagement-1',
        event_type: 'first_dispute_package_submitted',
        source_dispute_id: 'dispute-1',
        notes: 'Certified mail package accepted',
      }),
    }));
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(recordMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({
      engagementId: 'engagement-1', clientId: 'client-1', disputeId: 'dispute-1', requireRestoration: false,
      occurredAt: new Date('2026-01-01T00:00:00.000Z'),
    }));
    expect(requireCapabilityMock).toHaveBeenCalledWith('billing:client');
    expect(body).toMatchObject({
      id: 'event-1',
      client_id: 'client-1',
      service_engagement_id: 'engagement-1',
      event_type: 'first_dispute_package_submitted',
      source_dispute_id: 'dispute-1',
      recorded_by_id: 'admin-1',
      notes: 'Certified mail package accepted',
    });
  }, 30000);

  it('blocks Services Rendered recording when the Compliance Gate has blockers', async () => {
    const { POST } = await import('@/app/api/workspace/services-rendered-events/route');

    dbMock.select
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'dispute-1',
              clientId: 'client-1',
              status: 'sent',
              sentAt: new Date('2026-01-01T00:00:00.000Z'),
              submissionMethod: 'certified_mail',
            }]),
          }),
        }),
      })
      .mockReturnValueOnce(engagementRow());
    syncMock.mockResolvedValue(gateRecordsFor({ ...READY_GATE_FACTS, signedAgreement: null }));
    dbMock.insert.mockReturnValue({ values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }) });

    const response = await POST(new NextRequest('http://localhost/api/workspace/services-rendered-events', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1',
        service_engagement_id: 'engagement-1',
        event_type: 'first_dispute_package_submitted',
        source_dispute_id: 'dispute-1',
      }),
    }));
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toMatchObject({
      code: 'COMPLIANCE_GATE_BLOCKED',
      error: 'Compliance Gate must pass before recording Services Rendered',
    });
    expect(syncMock).toHaveBeenCalledWith('engagement-1');
    expect(body.blocking_checks).toEqual([
      'service_agreement_signed',
      'croa_disclosure_acknowledged',
      'cancellation_deadline_calculated',
      'cancellation_window_complete',
      'fee_terms_disclosed',
    ]);
    expect(dbMock.insert).not.toHaveBeenCalled();
  }, 30000);

  it('blocks Services Rendered recording when the source dispute belongs to a different Service Engagement', async () => {
    const { POST } = await import('@/app/api/workspace/services-rendered-events/route');

    dbMock.select.mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: 'dispute-1',
            clientId: 'client-1',
            serviceEngagementId: 'engagement-2',
            status: 'sent',
            sentAt: new Date('2026-01-01T00:00:00.000Z'),
            submissionMethod: 'certified_mail',
          }]),
        }),
      }),
    });

    const response = await POST(new NextRequest('http://localhost/api/workspace/services-rendered-events', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1',
        service_engagement_id: 'engagement-1',
        event_type: 'first_dispute_package_submitted',
        source_dispute_id: 'dispute-1',
      }),
    }));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'Source dispute does not belong to the Service Engagement' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  }, 30000);
  it('refuses Services Rendered for an engagement that is not active, whatever the gate says', async () => {
    const { POST } = await import('@/app/api/workspace/services-rendered-events/route');
    dbMock.select
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'dispute-1', clientId: 'client-1', status: 'sent',
              sentAt: new Date('2026-01-01T00:00:00.000Z'), submissionMethod: 'certified_mail',
            }]),
          }),
        }),
      })
      .mockReturnValueOnce(engagementRow());
    const { NextResponse } = await import('next/server');
    notActiveMock.mockResolvedValue(NextResponse.json({ error: 'The service engagement is not active', code: 'ENGAGEMENT_NOT_ACTIVE' }, { status: 409 }));
    syncMock.mockResolvedValue(gateRecordsFor());

    const response = await POST(new NextRequest('http://localhost/api/workspace/services-rendered-events', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1', service_engagement_id: 'engagement-1',
        event_type: 'first_dispute_package_submitted', source_dispute_id: 'dispute-1',
      }),
    }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'ENGAGEMENT_NOT_ACTIVE' });
    expect(notActiveMock).toHaveBeenCalledWith('engagement-1', { clientId: 'client-1' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  }, 30000);

  it('refuses an engagement that belongs to another client', async () => {
    const { POST } = await import('@/app/api/workspace/services-rendered-events/route');
    dbMock.select
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'dispute-1', clientId: 'client-1', status: 'sent',
              sentAt: new Date('2026-01-01T00:00:00.000Z'), submissionMethod: 'certified_mail',
            }]),
          }),
        }),
      })
      .mockReturnValueOnce(engagementRow('client-2'));

    const response = await POST(new NextRequest('http://localhost/api/workspace/services-rendered-events', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1', service_engagement_id: 'engagement-1',
        event_type: 'first_dispute_package_submitted', source_dispute_id: 'dispute-1',
      }),
    }));

    expect(response.status).toBe(404);
    expect(dbMock.insert).not.toHaveBeenCalled();
  }, 30000);

  it('refuses the event when a cancellation closes the engagement after the early check (locked recheck)', async () => {
    const { POST } = await import('@/app/api/workspace/services-rendered-events/route');
    dbMock.select
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'dispute-1',
              clientId: 'client-1',
              status: 'sent',
              sentAt: new Date('2026-01-01T00:00:00.000Z'),
              submissionMethod: 'certified_mail',
            }]),
          }),
        }),
      })
      .mockReturnValueOnce(engagementRow());
    syncMock.mockResolvedValue(gateRecordsFor());
    const { NextResponse } = await import('next/server');
    recordMock.mockResolvedValue({ kind: 'refused', response: NextResponse.json({ code: 'ENGAGEMENT_NOT_ACTIVE' }, { status: 409 }) });

    const response = await POST(new NextRequest('http://localhost/api/workspace/services-rendered-events', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1',
        service_engagement_id: 'engagement-1',
        event_type: 'first_dispute_package_submitted',
        source_dispute_id: 'dispute-1',
      }),
    }));

    expect(response.status).toBe(409);
    expect(recordMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({ engagementId: 'engagement-1', clientId: 'client-1', requireRestoration: false }));
    expect(dbMock.insert).not.toHaveBeenCalled();
  }, 30000);

  it('returns the existing event instead of recording a second first-package event (idempotent repeat)', async () => {
    const { POST } = await import('@/app/api/workspace/services-rendered-events/route');
    dbMock.select
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'dispute-2', clientId: 'client-1', status: 'sent',
              sentAt: new Date('2026-02-01T00:00:00.000Z'), submissionMethod: 'certified_mail',
            }]),
          }),
        }),
      })
      .mockReturnValueOnce(engagementRow());
    syncMock.mockResolvedValue(gateRecordsFor());
    recordMock.mockResolvedValue({ kind: 'existing', event: {
      id: 'event-1', clientId: 'client-1', serviceEngagementId: 'engagement-1',
      eventType: 'first_dispute_package_submitted', sourceDisputeId: 'dispute-1',
      occurredAt: new Date('2026-01-01T00:00:00.000Z'), recordedById: 'staff-1', notes: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    } });

    const response = await POST(new NextRequest('http://localhost/api/workspace/services-rendered-events', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1', service_engagement_id: 'engagement-1',
        event_type: 'first_dispute_package_submitted', source_dispute_id: 'dispute-2',
      }),
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 'event-1', source_dispute_id: 'dispute-1' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  }, 30000);
});
