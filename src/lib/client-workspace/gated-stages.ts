import type { engagementLifecycleStageEnum } from '@/db/schema';

type Stage = (typeof engagementLifecycleStageEnum.enumValues)[number];

/**
 * Stages that mean work on the client's file has started or finished. Reaching any of them needs a passed
 * Compliance Gate (CROA: no work before the agreement, disclosures, cancellation window and documents are in).
 * `closed` is not gated: an engagement can always be closed. Pure, so screens can label gated stages.
 */
export const COMPLIANCE_GATED_STAGES: ReadonlySet<Stage> = new Set<Stage>([
  'ready_for_first_work',
  'active_dispute_cycle',
  'awaiting_response',
  'results_review',
  'next_round_or_completed',
  'maintenance_monitoring',
]);

export function stageRequiresComplianceGate(stage: Stage): boolean {
  return COMPLIANCE_GATED_STAGES.has(stage);
}
