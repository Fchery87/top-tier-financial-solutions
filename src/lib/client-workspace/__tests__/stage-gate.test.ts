import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gateRecordsFor, READY_GATE_FACTS } from '@/__tests__/fixtures/compliance-gate';

const syncMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/compliance-gate-sync', () => ({ syncComplianceGate: syncMock }));

import { checkStageGate, COMPLIANCE_GATED_STAGES, stageRequiresComplianceGate } from '@/lib/client-workspace/stage-gate';
import { ENGAGEMENT_LIFECYCLE_STAGES } from '@/lib/client-workspace/stages';

beforeEach(() => vi.resetAllMocks());

describe('stageRequiresComplianceGate', () => {
  it('gates Ready for First Work and every later working stage, but not closing', () => {
    const from = ENGAGEMENT_LIFECYCLE_STAGES.indexOf('ready_for_first_work');
    const expected = ENGAGEMENT_LIFECYCLE_STAGES.slice(from).filter((stage) => stage !== 'closed');
    expect([...COMPLIANCE_GATED_STAGES].sort()).toEqual([...expected].sort());
    expect(stageRequiresComplianceGate('closed')).toBe(false);
    expect(stageRequiresComplianceGate('cancellation_window')).toBe(false);
  });
});

describe('checkStageGate', () => {
  it('allows any ungated target without reading the gate', async () => {
    expect(await checkStageGate({ engagementId: 'e-1', from: 'lead', to: 'onboarding_documents_required' })).toEqual({ allowed: true });
    expect(await checkStageGate({ engagementId: null, from: null, to: 'qualified' })).toEqual({ allowed: true });
    expect(syncMock).not.toHaveBeenCalled();
  });

  it('refuses a new engagement at a gated stage', async () => {
    expect(await checkStageGate({ engagementId: null, from: null, to: 'active_dispute_cycle' })).toEqual({ allowed: false, reason: 'new_engagement' });
    expect(syncMock).not.toHaveBeenCalled();
  });

  it('runs the gate when entering the gated stages and reports what blocks', async () => {
    syncMock.mockResolvedValue(gateRecordsFor({ ...READY_GATE_FACTS, clientUserId: null }));
    expect(await checkStageGate({ engagementId: 'e-1', from: 'cancellation_window', to: 'awaiting_response' }))
      .toEqual({ allowed: false, reason: 'gate_blocked', blockingChecks: ['client_identity_linked'] });
    expect(syncMock).toHaveBeenCalledWith('e-1');

    syncMock.mockResolvedValue(gateRecordsFor());
    expect(await checkStageGate({ engagementId: 'e-1', from: 'lead', to: 'ready_for_first_work' })).toEqual({ allowed: true });
  });

  it('treats a missing engagement as blocked by every check', async () => {
    syncMock.mockResolvedValue(null);
    const decision = await checkStageGate({ engagementId: 'gone', from: 'lead', to: 'ready_for_first_work' });
    expect(decision).toMatchObject({ allowed: false, reason: 'gate_blocked' });
  });

  it('does not re-run the gate for a move within the gated stages', async () => {
    expect(await checkStageGate({ engagementId: 'e-1', from: 'awaiting_response', to: 'results_review' })).toEqual({ allowed: true });
    expect(syncMock).not.toHaveBeenCalled();
  });
});
