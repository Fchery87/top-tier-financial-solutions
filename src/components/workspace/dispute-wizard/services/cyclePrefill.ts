import { BUREAUS, SECONDARY_BUREAUS, type InquiryItem, type NegativeItem, type PersonalInfoItem } from '../types';
import type { PrefillCycle } from '../hooks/useWizardInitialLoad';

export interface CyclePrefillPlan {
  selectedItems: string[];
  selectedPersonalItems: string[];
  selectedInquiryItems: string[];
  /** The bureaus each selected round item is sent to: its round entry, where it still appears. */
  itemBureaus: Record<string, string[]>;
  selectedBureaus: string[];
  selectedEvidenceIds: string[];
  reasons: Array<{ itemId: string; reasonCode: string; reasonText: string }>;
  /** Why part of the round list was left out, shown above the wizard. */
  notices: string[];
}

const ALL_BUREAUS = [...BUREAUS, ...SECONDARY_BUREAUS];
const bureauLabel = (code: string) => ALL_BUREAUS.find((bureau) => bureau.code === code)?.label ?? code;
const GONE = 'A round list item is no longer on the client\'s file and was left out.';

/**
 * What the wizard preselects from a round list, against the client's current (effective) items.
 * Only preselection: every step's validation and the server's gates still run on the result.
 */
export function planCyclePrefill(
  cycle: PrefillCycle,
  negativeItems: NegativeItem[],
  itemAppearsOnBureau: (item: NegativeItem, bureau: string) => boolean,
  personalInfoItems: PersonalInfoItem[] = [],
  inquiryItems: InquiryItem[] = [],
): CyclePrefillPlan {
  const byId = new Map(negativeItems.map((item) => [item.id, item]));
  const plan: CyclePrefillPlan = { selectedItems: [], selectedPersonalItems: [], selectedInquiryItems: [], itemBureaus: {}, selectedBureaus: [], selectedEvidenceIds: [], reasons: [], notices: [] };
  const bureaus = new Set<string>();
  const evidence = new Set<string>();

  const agencies = new Set<string>();

  for (const entry of cycle.items) {
    if (entry.itemKind === 'secondary_bureau') {
      entry.bureaus.forEach((bureau) => { bureaus.add(bureau); agencies.add(bureau); });
      entry.evidenceDocumentIds.forEach((id) => evidence.add(id));
      continue;
    }
    if (entry.itemKind === 'personal_info' || entry.itemKind === 'inquiry') {
      const personal = entry.itemKind === 'personal_info';
      const id = entry.itemId ?? entry.negativeItemId;
      const selected = personal ? plan.selectedPersonalItems : plan.selectedInquiryItems;
      if (!(personal ? personalInfoItems : inquiryItems).some((candidate) => candidate.id === id)) {
        plan.notices.push(GONE);
        continue;
      }
      if (!selected.includes(id)) selected.push(id);
      plan.itemBureaus[id] = entry.bureaus;
      entry.bureaus.forEach((bureau) => bureaus.add(bureau));
      entry.evidenceDocumentIds.forEach((documentId) => evidence.add(documentId));
      continue;
    }
    const item = byId.get(entry.negativeItemId);
    if (!item) {
      plan.notices.push(GONE);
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

  // A personal item or inquiry is lettered to the bureau that reports it, so one outside the round's bureaus gets none.
  const unlettered = [
    ...personalInfoItems.filter((item) => plan.selectedPersonalItems.includes(item.id)).map((item) => ({ bureau: item.bureau, name: 'A personal information item' })),
    ...inquiryItems.filter((item) => plan.selectedInquiryItems.includes(item.id)).map((item) => ({ bureau: item.bureau, name: `The ${item.creditor_name} inquiry` })),
  ];
  for (const item of unlettered) {
    if (item.bureau && bureaus.has(item.bureau.toLowerCase())) continue;
    const where = item.bureau ? `by ${bureauLabel(item.bureau.toLowerCase())}, which this round list does not include` : 'by no known bureau';
    plan.notices.push(`${item.name} is reported ${where}, so no letter will be generated for it.`);
  }

  const nothingSelected = plan.selectedItems.length + plan.selectedPersonalItems.length + plan.selectedInquiryItems.length === 0;
  const covered = new Set([
    ...plan.selectedItems.flatMap((id) => plan.itemBureaus[id] ?? []),
    ...unlettered.map((item) => item.bureau?.toLowerCase()),
  ]);
  for (const agency of agencies) {
    if (nothingSelected) {
      plan.notices.push(`${bureauLabel(agency)} is preselected for this round; choose the items its letter should cover.`);
    } else if (!covered.has(agency)) {
      bureaus.delete(agency);
      plan.notices.push(`${bureauLabel(agency)} is in this round list, but none of its items goes to it, so no ${bureauLabel(agency)} letter will be generated. Start that letter separately from the client's Secondary Bureaus checklist.`);
    }
  }
  plan.selectedBureaus = ALL_BUREAUS.map((bureau) => bureau.code).filter((code) => bureaus.has(code));
  plan.selectedEvidenceIds = [...evidence];
  return plan;
}
