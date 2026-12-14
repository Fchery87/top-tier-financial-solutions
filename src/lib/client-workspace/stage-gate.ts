import { getBlockingComplianceGateChecks } from '@/lib/compliance-gate';
import { syncComplianceGate } from '@/lib/compliance-gate-sync';
import type { EngagementLifecycleStage } from '@/lib/client-workspace/stages';
import { stageRequiresComplianceGate } from '@/lib/client-workspace/gated-stages';

export { COMPLIANCE_GATED_STAGES, stageRequiresComplianceGate } from '@/lib/client-workspace/gated-stages';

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
