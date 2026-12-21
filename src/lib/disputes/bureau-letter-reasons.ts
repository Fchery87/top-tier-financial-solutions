import { analyzeItemsForBureau } from '@/lib/disputes/item-analysis';
import { applyLetterFindings, loadLetterFindings } from '@/lib/letter-findings';

/**
 * The reasons and cited findings of a letter to one bureau, decided from the database for that bureau only: the item
 * analysis, then the cross-bureau, timeline and tradeline findings. Every path that writes a bureau letter (wizard,
 * quick re-dispute, escalation runner) takes its findings from here, so they cannot drift apart.
 */
export async function bureauLetterReasons(input: {
  clientId: string;
  itemIds: string[];
  bureau: string;
  round: number;
  reasonCodes: string[];
}): Promise<{ reasonCodes: string[]; metro2Violations?: string[] }> {
  const analyses = await analyzeItemsForBureau(input);
  const findings = await loadLetterFindings({ clientId: input.clientId, negativeItemIds: input.itemIds, bureau: input.bureau });
  return applyLetterFindings(findings, {
    reasonCodes: input.reasonCodes,
    metro2Violations: analyses.flatMap(analysis => analysis.metro2Violations),
  });
}
