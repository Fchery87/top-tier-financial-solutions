import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { READY_GATE_FACTS, gateRecordsFor } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
}));

const setStageMock = vi.hoisted(() => vi.fn());
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const syncMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/compliance-gate-sync', () => ({
  syncComplianceGate: syncMock,
}));

const archivedMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/client-workspace/stages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-workspace/stages')>()),
  setEngagementStage: setStageMock,
}));

// Archived-client guard: resolves to a 409 response for an archived client, and to nothing (falsy) otherwise.
vi.mock('@/lib/client-workspace/client-active', () => ({ clientArchivedResponse: archivedMock }));

vi.mock('@/db/client', () => ({
  db: dbMock,
}));

vi.mock('@/lib/admin-session', () => ({
  requireCapability: requireCapabilityMock,
}));

function createRequest(body: unknown) {
  return new NextRequest('http://localhost/api/workspace/service-engagements', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
}

describe('POST /api/workspace/service-engagements', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 'staff@example.com', role: 'staff' });
  });

  it('creates a credit restoration engagement for a client', async () => {
    const { POST } = await import('@/app/api/workspace/service-engagements/route');
    const clientLookup = [{ id: 'client-1' }];
    const activeLookup: unknown[] = [];
    const created = [{
      id: 'engagement-1',
      clientId: 'client-1',
      serviceType: 'credit_restoration',
      status: 'active',
      lifecycleStage: 'lead',
      openedAt: new Date('2026-01-01T00:00:00.000Z'),
      closedAt: null,
      closureReason: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    }];

    dbMock.select
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(clientLookup) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(activeLookup) }) }) });
    dbMock.insert.mockReturnValue({ values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(created) }) });

    const response = await POST(createRequest({ client_id: 'client-1', service_type: 'credit_restoration' }));
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(requireCapabilityMock).toHaveBeenCalledWith('agreements:write');
    expect(body).toMatchObject({
      id: 'engagement-1',
      client_id: 'client-1',
      service_type: 'credit_restoration',
      status: 'active',
      lifecycle_stage: 'lead',
    });
  }, 30000);

  it('creates with lead then routes a non-lead stage through setEngagementStage', async () => {
    const { POST } = await import('@/app/api/workspace/service-engagements/route');
    const row = {
      id: 'engagement-1', clientId: 'client-1', serviceType: 'credit_restoration', status: 'active',
      lifecycleStage: 'lead', openedAt: new Date('2026-01-01T00:00:00.000Z'), closedAt: null, closureReason: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'), updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    const values = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([row]) });
    dbMock.select
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'client-1' }]) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ ...row, lifecycleStage: 'qualified' }]) }) }) });
    dbMock.insert.mockReturnValue({ values });
    setStageMock.mockResolvedValue({ result: 'updated' });

    const response = await POST(createRequest({ client_id: 'client-1', service_type: 'credit_restoration', lifecycle_stage: 'qualified' }));
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ lifecycleStage: 'lead' }));
    expect(setStageMock).toHaveBeenCalledWith({ engagementId: 'engagement-1', stage: 'qualified', now: expect.any(Date) });
    expect(body.lifecycle_stage).toBe('qualified');
  }, 30000);

  it.each(['ready_for_first_work', 'active_dispute_cycle', 'maintenance_monitoring'])(
    'refuses to create an engagement directly at %s, before any write',
    async (stage) => {
      const { POST } = await import('@/app/api/workspace/service-engagements/route');
      const response = await POST(createRequest({ client_id: 'client-1', service_type: 'credit_restoration', lifecycle_stage: stage }));
      const body = await response.json();
      expect(response.status).toBe(409);
      expect(body.error).toMatch(/^Compliance Gate must pass before Ready for First Work/);
      expect(dbMock.insert).not.toHaveBeenCalled();
      expect(setStageMock).not.toHaveBeenCalled();
    },
    30000,
  );

  it('rejects an invalid lifecycle stage on create', async () => {
    const { POST } = await import('@/app/api/workspace/service-engagements/route');
    const response = await POST(createRequest({ client_id: 'client-1', service_type: 'credit_restoration', lifecycle_stage: 'bogus' }));
    expect(response.status).toBe(400);
    expect(dbMock.insert).not.toHaveBeenCalled();
  }, 30000);

  it('answers 409 CLIENT_ARCHIVED when opening an engagement for an archived client, writing nothing', async () => {
    const { POST } = await import('@/app/api/workspace/service-engagements/route');
    dbMock.select.mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'client-1', archivedAt: new Date('2026-12-01T00:00:00Z') }]) }) }) });

    const response = await POST(createRequest({ client_id: 'client-1', service_type: 'credit_restoration' }));

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('CLIENT_ARCHIVED');
    expect(dbMock.insert).not.toHaveBeenCalled();
  }, 30000);

  it('blocks a second active engagement for the same service type', async () => {
    const { POST } = await import('@/app/api/workspace/service-engagements/route');

    dbMock.select
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'client-1' }]) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'existing-1' }]) }) }) });

    const response = await POST(createRequest({ client_id: 'client-1', service_type: 'credit_restoration' }));
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.error).toBe('Client already has an active engagement for this service type');
  }, 30000);
});

describe('GET /api/workspace/service-engagements', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 'staff@example.com', role: 'staff' });
  });

  it('lists engagements for a client', async () => {
    const { GET } = await import('@/app/api/workspace/service-engagements/route');
    const rows = [{
      id: 'engagement-1',
      clientId: 'client-1',
      serviceType: 'credit_audit',
      status: 'active',
      lifecycleStage: 'lead',
      openedAt: new Date('2026-01-01T00:00:00.000Z'),
      closedAt: null,
      closureReason: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    }];

    dbMock.select.mockReturnValue({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }) });

    const response = await GET(new NextRequest('http://localhost/api/workspace/service-engagements?client_id=client-1'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(requireCapabilityMock).toHaveBeenCalledWith('agreements:read');
    expect(body.items).toEqual([
      expect.objectContaining({
        id: 'engagement-1',
        client_id: 'client-1',
        service_type: 'credit_audit',
        lifecycle_stage: 'lead',
      }),
    ]);
  }, 30000);
});

describe('PATCH /api/workspace/service-engagements', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 'staff@example.com', role: 'staff' });
  });

  it('blocks ready_for_first_work when compliance gate checks are incomplete', async () => {
    const { PATCH } = await import('@/app/api/workspace/service-engagements/route');

    dbMock.select
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'engagement-1', lifecycleStage: 'cancellation_window' }]) }) }) });
    syncMock.mockResolvedValue(gateRecordsFor({ ...READY_GATE_FACTS, clientUserId: null }));

    const response = await PATCH(createRequest({ id: 'engagement-1', lifecycle_stage: 'ready_for_first_work' }));
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.error).toBe('Compliance Gate must pass before Ready for First Work');
    expect(syncMock).toHaveBeenCalledWith('engagement-1');
    expect(body.blocking_checks).toEqual(['client_identity_linked']);
  }, 30000);

  it('allows ready_for_first_work when every compliance gate check passes', async () => {
    const { PATCH } = await import('@/app/api/workspace/service-engagements/route');
    const updated = [{
      id: 'engagement-1',
      clientId: 'client-1',
      serviceType: 'credit_restoration',
      status: 'active',
      lifecycleStage: 'ready_for_first_work',
      openedAt: new Date('2026-01-01T00:00:00.000Z'),
      closedAt: null,
      closureReason: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    }];

    dbMock.select
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'engagement-1', lifecycleStage: 'cancellation_window' }]) }) }) });
    syncMock.mockResolvedValue(gateRecordsFor());
    dbMock.select
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(updated) }) }) });
    setStageMock.mockResolvedValue({ result: 'updated' });

    const response = await PATCH(createRequest({ id: 'engagement-1', lifecycle_stage: 'ready_for_first_work' }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(setStageMock).toHaveBeenCalledWith({
      engagementId: 'engagement-1',
      stage: 'ready_for_first_work',
      now: expect.any(Date),
      expectedFrom: 'cancellation_window',
    });
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(body.lifecycle_stage).toBe('ready_for_first_work');
  }, 30000);

  it('returns 404 when the engagement vanishes after the stage write', async () => {
    const { PATCH } = await import('@/app/api/workspace/service-engagements/route');
    dbMock.select
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'engagement-1', lifecycleStage: 'cancellation_window' }]) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }) });
    setStageMock.mockResolvedValue({ result: 'updated' });

    const response = await PATCH(createRequest({ id: 'engagement-1', lifecycle_stage: 'qualified' }));
    expect(response.status).toBe(404);
  }, 30000);

  const stagedRow = (lifecycleStage: string) => [{
    id: 'engagement-1', clientId: 'client-1', serviceType: 'credit_restoration', status: 'active', lifecycleStage,
    openedAt: new Date('2026-01-01T00:00:00.000Z'), closedAt: null, closureReason: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'), updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  }];
  const current = (lifecycleStage: string) =>
    ({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'engagement-1', lifecycleStage }]) }) }) });
  const reread = (lifecycleStage: string) =>
    ({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(stagedRow(lifecycleStage)) }) }) });

  it.each(['active_dispute_cycle', 'awaiting_response', 'maintenance_monitoring'])(
    'blocks a jump from an onboarding stage straight to %s when the gate fails',
    async (stage) => {
      const { PATCH } = await import('@/app/api/workspace/service-engagements/route');
      dbMock.select.mockReturnValueOnce(current('lead'));
      syncMock.mockResolvedValue(gateRecordsFor({ ...READY_GATE_FACTS, clientUserId: null }));

      const response = await PATCH(createRequest({ id: 'engagement-1', lifecycle_stage: stage }));
      const body = await response.json();

      expect(response.status).toBe(409);
      expect(syncMock).toHaveBeenCalledWith('engagement-1');
      expect(body.blocking_checks).toEqual(['client_identity_linked']);
      expect(setStageMock).not.toHaveBeenCalled();
    },
    30000,
  );

  it('allows a jump into the active stages once the gate passes', async () => {
    const { PATCH } = await import('@/app/api/workspace/service-engagements/route');
    dbMock.select.mockReturnValueOnce(current('onboarding_documents_required')).mockReturnValueOnce(reread('active_dispute_cycle'));
    syncMock.mockResolvedValue(gateRecordsFor());
    setStageMock.mockResolvedValue({ result: 'updated' });

    const response = await PATCH(createRequest({ id: 'engagement-1', lifecycle_stage: 'active_dispute_cycle' }));

    expect(response.status).toBe(200);
    expect(setStageMock).toHaveBeenCalledWith({ engagementId: 'engagement-1', stage: 'active_dispute_cycle', now: expect.any(Date), expectedFrom: 'onboarding_documents_required' });
  }, 30000);

  it('does not re-run the gate for a move within the active stages (the gate was already crossed)', async () => {
    const { PATCH } = await import('@/app/api/workspace/service-engagements/route');
    dbMock.select.mockReturnValueOnce(current('awaiting_response')).mockReturnValueOnce(reread('results_review'));
    setStageMock.mockResolvedValue({ result: 'updated' });

    const response = await PATCH(createRequest({ id: 'engagement-1', lifecycle_stage: 'results_review' }));

    expect(response.status).toBe(200);
    expect(syncMock).not.toHaveBeenCalled();
  }, 30000);

  it('lets an engagement be closed without the gate', async () => {
    const { PATCH } = await import('@/app/api/workspace/service-engagements/route');
    dbMock.select.mockReturnValueOnce(current('lead')).mockReturnValueOnce(reread('closed'));
    setStageMock.mockResolvedValue({ result: 'updated' });

    const response = await PATCH(createRequest({ id: 'engagement-1', lifecycle_stage: 'closed' }));

    expect(response.status).toBe(200);
    expect(syncMock).not.toHaveBeenCalled();
  }, 30000);

  it('answers 409 STAGE_CHANGED, writing nothing more, when another move won the race after the gate passed', async () => {
    const { PATCH } = await import('@/app/api/workspace/service-engagements/route');
    dbMock.select.mockReturnValueOnce(current('onboarding_documents_required'));
    syncMock.mockResolvedValue(gateRecordsFor());
    setStageMock.mockResolvedValue({ result: 'stage_changed' });

    const response = await PATCH(createRequest({ id: 'engagement-1', lifecycle_stage: 'active_dispute_cycle' }));

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('STAGE_CHANGED');
    expect(dbMock.select).toHaveBeenCalledTimes(1);
  }, 30000);

  it('answers 409 CLIENT_ARCHIVED for an archived client before any gate or write', async () => {
    const { PATCH } = await import('@/app/api/workspace/service-engagements/route');
    const { NextResponse } = await import('next/server');
    dbMock.select.mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'engagement-1', clientId: 'client-1', lifecycleStage: 'lead' }]) }) }) });
    archivedMock.mockResolvedValue(NextResponse.json({ code: 'CLIENT_ARCHIVED' }, { status: 409 }));

    const response = await PATCH(createRequest({ id: 'engagement-1', lifecycle_stage: 'qualified' }));

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('CLIENT_ARCHIVED');
    expect(archivedMock).toHaveBeenCalledWith('client-1');
    expect(syncMock).not.toHaveBeenCalled();
    expect(setStageMock).not.toHaveBeenCalled();
  }, 30000);

  it('rejects a lifecycle stage outside the canonical enum', async () => {
    const { PATCH } = await import('@/app/api/workspace/service-engagements/route');

    const response = await PATCH(createRequest({ id: 'engagement-1', lifecycle_stage: 'not_a_stage' }));

    expect(response.status).toBe(400);
    expect(setStageMock).not.toHaveBeenCalled();
  }, 30000);
});
