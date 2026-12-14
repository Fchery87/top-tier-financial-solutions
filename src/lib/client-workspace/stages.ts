import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { engagementLifecycleStageEnum, serviceEngagements } from '@/db/schema';
import { onStageChanged } from '@/lib/client-requests/hooks';

export const ENGAGEMENT_LIFECYCLE_STAGES = engagementLifecycleStageEnum.enumValues;
export type EngagementLifecycleStage = (typeof ENGAGEMENT_LIFECYCLE_STAGES)[number];
export type StageGroup = 'lead' | 'consultation' | 'agreement' | 'onboarding' | 'active' | 'completed';
export const STAGE_GROUPS: readonly StageGroup[] = ['lead', 'consultation', 'agreement', 'onboarding', 'active', 'completed'];

const GROUP: Record<EngagementLifecycleStage, StageGroup> = {
  lead: 'lead',
  consultation_scheduled: 'consultation', qualified: 'consultation',
  agreement_sent: 'agreement', agreement_signed: 'agreement', cancellation_window: 'agreement',
  onboarding_documents_required: 'onboarding', ready_for_first_work: 'onboarding',
  active_dispute_cycle: 'active', awaiting_response: 'active', results_review: 'active', next_round_or_completed: 'active',
  maintenance_monitoring: 'completed', closed: 'completed',
};

export function stageGroupFor(stage: EngagementLifecycleStage): StageGroup {
  return GROUP[stage];
}

export function stageCaption(stage: EngagementLifecycleStage): string {
  const words = stage.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The one stage writer. service_engagements.lifecycle_stage is canonical; callers run checkStageGate first. */
export async function setEngagementStage(input: {
  engagementId: string;
  stage: EngagementLifecycleStage;
  now: Date;
}): Promise<{ result: 'updated' } | { result: 'not_found' }> {
  const [engagement] = await db
    .update(serviceEngagements)
    .set({ lifecycleStage: input.stage, updatedAt: input.now })
    .where(eq(serviceEngagements.id, input.engagementId))
    .returning({ id: serviceEngagements.id });
  if (!engagement) return { result: 'not_found' };
  // The hook never throws, so request bookkeeping cannot undo the stage change.
  await onStageChanged(input.engagementId, input.stage, input.now);
  return { result: 'updated' };
}

/** The lifecycle stage an engagement enters when staff move it into a group (pipeline drag): the group's first stage. */
export const GROUP_ENTRY_STAGE: Record<StageGroup, EngagementLifecycleStage> = {
  lead: 'lead',
  consultation: 'consultation_scheduled',
  agreement: 'agreement_sent',
  onboarding: 'onboarding_documents_required',
  active: 'active_dispute_cycle',
  completed: 'maintenance_monitoring',
};
