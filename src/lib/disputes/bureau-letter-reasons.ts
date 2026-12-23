import { analyzeItemsForBureau } from '@/lib/disputes/item-analysis';
import { applyLetterFindings, isCitable, loadLetterFindings } from '@/lib/letter-findings';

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
}): Promise<{ reasonCodes: string[]; metro2Violations?: string[]; findingsByItem: Record<string, string[]>; reasonCodesByItem: Record<string, string[]> }> {
  const analyses = await analyzeItemsForBureau(input);
  const findings = await loadLetterFindings({ clientId: input.clientId, negativeItemIds: input.itemIds, bureau: input.bureau });
  // The same findings per item, so a letter prints each under its own item.
  const findingsByItem: Record<string, string[]> = {};
  const add = (itemId: string | undefined, texts: string[]) => {
    const id = itemId ?? (input.itemIds.length === 1 ? input.itemIds[0] : undefined);
    if (id) findingsByItem[id] = [...new Set([...(findingsByItem[id] ?? []), ...texts])];
  };
  for (const analysis of analyses) add(analysis.itemId, analysis.metro2Violations);
  const reasonCodesByItem: Record<string, string[]> = {};
  for (const finding of findings.filter(isCitable)) {
    add(finding.itemId, [finding.text]);
    const id = finding.itemId ?? (input.itemIds.length === 1 ? input.itemIds[0] : undefined);
    if (id) reasonCodesByItem[id] = [...new Set([...(reasonCodesByItem[id] ?? []), finding.reasonCode])];
  }
  return {
    ...applyLetterFindings(findings, {
      reasonCodes: input.reasonCodes,
      metro2Violations: analyses.flatMap(analysis => analysis.metro2Violations),
    }),
    findingsByItem,
    reasonCodesByItem,
  };
}
