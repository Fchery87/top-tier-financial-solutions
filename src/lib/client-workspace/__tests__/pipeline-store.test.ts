// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const gateMock = vi.hoisted(() => vi.fn());
const setStageMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/client-workspace/stage-gate', () => ({ checkStageGate: gateMock }));
vi.mock('@/lib/client-requests/hooks', () => ({ onStageChanged: vi.fn() }));
vi.mock('@/lib/client-workspace/stages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-workspace/stages')>()),
  setEngagementStage: setStageMock,
}));
vi.mock('@/lib/client-display-identity', () => ({
  decryptClientName: (first: string, last: string) => ({ firstName: first, lastName: last, fullName: `${first} ${last}` }),
}));

import { loadPipeline, moveClientToStageGroup } from '@/lib/client-workspace/pipeline-store';

const now = new Date('2026-12-14T00:00:00.000Z');
const engagement = (id: string, clientId: string, serviceType: string, lifecycleStage: string) => ({
  id, clientId, serviceType, lifecycleStage, openedAt: new Date('2026-01-01'), updatedAt: new Date('2026-12-10'),
});

beforeEach(() => vi.clearAllMocks());

describe('loadPipeline', () => {
  it('groups clients by their primary active engagement lifecycle_stage; no engagement means Lead', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([
        { id: 'c1', firstName: 'A', lastName: 'One', email: 'a@x.io', assignedTo: null, assignedToName: null, createdAt: now, updatedAt: now },
        { id: 'c2', firstName: 'B', lastName: 'Two', email: 'b@x.io', assignedTo: null, assignedToName: null, createdAt: now, updatedAt: now },
      ]))
      .mockReturnValueOnce(queryChain([
        engagement('e-audit', 'c1', 'credit_audit', 'closed'),
        engagement('e-rest', 'c1', 'credit_restoration', 'awaiting_response'),
      ]))
      .mockReturnValueOnce(queryChain([]));

    const pipeline = await loadPipeline(now);

    expect(pipeline.stages.active.map((client) => client.id)).toEqual(['c1']);
    expect(pipeline.stages.active[0]).toMatchObject({ engagementId: 'e-rest', lifecycleStage: 'awaiting_response', daysInStage: 4 });
    expect(pipeline.stages.lead.map((client) => client.id)).toEqual(['c2']);
    expect(pipeline.counts).toMatchObject({ active: 1, lead: 1, total: 2 });
  });
});

describe('moveClientToStageGroup', () => {
  const lookups = (engagements: unknown[]) => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'c1' }])).mockReturnValueOnce(queryChain(engagements));
  };

  it('runs the Compliance Gate and refuses with the blockers', async () => {
    lookups([engagement('e1', 'c1', 'credit_restoration', 'cancellation_window')]);
    gateMock.mockResolvedValue({ allowed: false, reason: 'gate_blocked', blockingChecks: ['Signed agreement'] });
    expect(await moveClientToStageGroup({ clientId: 'c1', group: 'active', now })).toEqual({ result: 'gate_blocked', blockingChecks: ['Signed agreement'] });
    expect(gateMock).toHaveBeenCalledWith({ engagementId: 'e1', from: 'cancellation_window', to: 'active_dispute_cycle' });
    expect(setStageMock).not.toHaveBeenCalled();
  });

  it('moves the engagement to the group entry stage when allowed', async () => {
    lookups([engagement('e1', 'c1', 'credit_restoration', 'lead')]);
    gateMock.mockResolvedValue({ allowed: true });
    setStageMock.mockResolvedValue({ result: 'updated' });
    expect(await moveClientToStageGroup({ clientId: 'c1', group: 'agreement', now })).toEqual({ result: 'moved' });
    expect(setStageMock).toHaveBeenCalledWith({ engagementId: 'e1', stage: 'agreement_sent', now, expectedFrom: 'lead' });
  });

  it('reports stage_changed when the engagement moved after the gate passed', async () => {
    lookups([engagement('e1', 'c1', 'credit_restoration', 'lead')]);
    gateMock.mockResolvedValue({ allowed: true });
    setStageMock.mockResolvedValue({ result: 'stage_changed' });
    expect(await moveClientToStageGroup({ clientId: 'c1', group: 'agreement', now })).toEqual({ result: 'stage_changed' });
  });

  it('refuses to move an archived client, before reading engagements or the gate', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'c1', archivedAt: new Date('2026-12-01') }]));
    expect(await moveClientToStageGroup({ clientId: 'c1', group: 'agreement', now })).toEqual({ result: 'client_archived' });
    expect(dbMock.select).toHaveBeenCalledTimes(1);
    expect(gateMock).not.toHaveBeenCalled();
    expect(setStageMock).not.toHaveBeenCalled();
  });

  it('reports no active engagement and a no-op move', async () => {
    lookups([]);
    expect(await moveClientToStageGroup({ clientId: 'c1', group: 'agreement', now })).toEqual({ result: 'no_active_engagement' });
    lookups([engagement('e1', 'c1', 'credit_restoration', 'agreement_signed')]);
    expect(await moveClientToStageGroup({ clientId: 'c1', group: 'agreement', now })).toEqual({ result: 'unchanged' });
    expect(gateMock).not.toHaveBeenCalled();
  });
});
