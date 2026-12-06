import { BUREAUS, type NegativeItem } from '../types';
import type { PrefillCycle } from '../hooks/useWizardInitialLoad';

export interface CyclePrefillPlan {
  selectedItems: string[];
  /** The bureaus each selected round item is sent to: its round entry, where it still appears. */
  itemBureaus: Record<string, string[]>;
  selectedBureaus: string[];
  selectedEvidenceIds: string[];
  reasons: Array<{ itemId: string; reasonCode: string; reasonText: string }>;
  /** Why part of the round list was left out, shown above the wizard. */
  notices: string[];
}

const bureauLabel = (code: string) => BUREAUS.find((bureau) => bureau.code === code)?.label ?? code;

/**
 * What the wizard preselects from a round list, against the client's current (effective) items.
 * Only preselection: every step's validation and the server's gates still run on the result.
 */
export function planCyclePrefill(
  cycle: PrefillCycle,
  negativeItems: NegativeItem[],
  itemAppearsOnBureau: (item: NegativeItem, bureau: string) => boolean,
): CyclePrefillPlan {
  const byId = new Map(negativeItems.map((item) => [item.id, item]));
  const plan: CyclePrefillPlan = { selectedItems: [], itemBureaus: {}, selectedBureaus: [], selectedEvidenceIds: [], reasons: [], notices: [] };
  const bureaus = new Set<string>();
  const evidence = new Set<string>();

  for (const entry of cycle.items) {
    const item = byId.get(entry.negativeItemId);
    if (!item) {
      plan.notices.push('A round list item is no longer on the client\'s file and was left out.');
      continue;
    }
    if (item.disposition === 'not_disputing') {
      plan.notices.push(`${item.creditor_name} is marked not disputing and was left out.`);
      continue;
    }
    const kept = entry.bureaus.filter((bureau) => itemAppearsOnBureau(item, bureau));
    for (const bureau of entry.bureaus.filter((candidate) => !kept.includes(candidate))) {
      const label = bureauLabel(bureau);
      plan.notices.push(`${item.creditor_name} is no longer reported by ${label}, so no ${label} letter will be generated for it.`);
    }
    if (kept.length === 0) continue;

    plan.selectedItems.push(item.id);
    plan.itemBureaus[item.id] = kept;
    plan.reasons.push({ itemId: item.id, reasonCode: entry.reasonCode, reasonText: entry.reasonText });
    kept.forEach((bureau) => bureaus.add(bureau));
    entry.evidenceDocumentIds.forEach((id) => evidence.add(id));
  }

  plan.selectedBureaus = BUREAUS.map((bureau) => bureau.code).filter((code) => bureaus.has(code));
  plan.selectedEvidenceIds = [...evidence];
  return plan;
}
