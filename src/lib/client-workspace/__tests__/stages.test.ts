import { describe, expect, it } from 'vitest';
import { clientStageEnum, engagementLifecycleStageEnum } from '@/db/schema';
import {
  ENGAGEMENT_LIFECYCLE_STAGES,
  STAGE_GROUPS,
  stageCaption,
  stageGroupFor,
  type StageGroup,
} from '@/lib/client-workspace/stages';

describe('stage grouping', () => {
  it('maps every canonical stage to one of the six groups', () => {
    const expected: Record<string, string> = {
      lead: 'lead', consultation_scheduled: 'consultation', qualified: 'consultation',
      agreement_sent: 'agreement', agreement_signed: 'agreement', cancellation_window: 'agreement',
      onboarding_documents_required: 'onboarding', ready_for_first_work: 'onboarding',
      active_dispute_cycle: 'active', awaiting_response: 'active', results_review: 'active', next_round_or_completed: 'active',
      maintenance_monitoring: 'completed', closed: 'completed',
    };
    for (const stage of ENGAGEMENT_LIFECYCLE_STAGES) expect(stageGroupFor(stage)).toBe(expected[stage]);
    expect(STAGE_GROUPS).toEqual(['lead', 'consultation', 'agreement', 'onboarding', 'active', 'completed']);
  });

  it('captions stages in plain words', () => {
    expect(stageCaption('cancellation_window')).toBe('Cancellation window');
    expect(stageCaption('next_round_or_completed')).toBe('Next round or completed');
  });

  it('keeps the stage groups identical to the client stage enum', () => {
    const check: StageGroup[] = [...clientStageEnum.enumValues];
    expect(check).toEqual([...STAGE_GROUPS]);
    expect([...ENGAGEMENT_LIFECYCLE_STAGES]).toEqual([...engagementLifecycleStageEnum.enumValues]);
  });
});
