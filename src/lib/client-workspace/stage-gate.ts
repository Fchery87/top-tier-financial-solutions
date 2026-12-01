import { getBlockingComplianceGateChecks } from '@/lib/compliance-gate';
import { syncComplianceGate } from '@/lib/compliance-gate-sync';
import type { EngagementLifecycleStage } from '@/lib/client-workspace/stages';

/**
 * Stages that mean work on the client's file has started or finished. Reaching any of them needs a passed
 * Compliance Gate (CROA: no work before the agreement, disclosures, cancellation window and documents are in).
 * `closed` is not gated: an engagement can always be closed.
 */
export const COMPLIANCE_GATED_STAGES: ReadonlySet<EngagementLifecycleStage> = new Set<EngagementLifecycleStage>([
  'ready_for_first_work',
  'active_dispute_cycle',
  'awaiting_response',
  'results_review',
  'next_round_or_completed',
  'maintenance_monitoring',
]);

export function stageRequiresComplianceGate(stage: EngagementLifecycleStage): boolean {
  return COMPLIANCE_GATED_STAGES.has(stage);
}

export type StageGateDecision =
  | { allowed: true }
  | { allowed: false; reason: 'gate_blocked'; blockingChecks: string[] }
  | { allowed: false; reason: 'new_engagement' };

/**
 * The one guard every stage writer runs before `setEngagementStage`.
 *
 * - A new engagement (`from: null`) may not start at a gated stage. Its gate cannot pass: the attested checks are
 *   recorded per engagement, and a new engagement has none yet.
 * - An existing engagement entering the gated range from an earlier stage must pass the gate, recomputed now.
 * - Moves within the gated range (the gate was already crossed) and moves to an ungated stage are allowed.
 */
export async function checkStageGate(input: {
  engagementId: string | null;
  from: EngagementLifecycleStage | null;
  to: EngagementLifecycleStage;
}): Promise<StageGateDecision> {
  if (!stageRequiresComplianceGate(input.to)) return { allowed: true };
  if (input.from === null || input.engagementId === null) return { allowed: false, reason: 'new_engagement' };
  if (stageRequiresComplianceGate(input.from)) return { allowed: true };
  const records = await syncComplianceGate(input.engagementId);
  const blockingChecks = getBlockingComplianceGateChecks(records ?? []);
  return blockingChecks.length > 0 ? { allowed: false, reason: 'gate_blocked', blockingChecks } : { allowed: true };
}
