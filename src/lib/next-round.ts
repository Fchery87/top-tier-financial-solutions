import { z } from 'zod';
import { isBureauDispute } from '@/lib/dispute-policy-decision';
import type { SpecificBureau } from '@/lib/tradeline-matching';
import { normalizeTypedDisputeItem } from '@/lib/typed-dispute-items';
import { ALL_BUREAU_IDS, BIG_THREE_BUREAU_IDS, isKnownBureauId } from '@/lib/typed-dispute-items';

/**
 * The next-round list: the negative items and bureaus staff picked for the engagement's next
 * dispute round, held in the draft `dispute_cycles.item_selection`. Pure rules only; the store
 * (next-round-store.ts) loads and saves.
 */

const BUREAUS = BIG_THREE_BUREAU_IDS;
export const OPEN_DISPUTE_STATUSES = ['draft', 'ready', 'sent', 'in_progress'] as const;

const legacySelectionEntrySchema = z.object({
  negativeItemId: z.string().min(1),
  bureaus: z.array(z.enum(BUREAUS)).min(1),
  reasonCode: z.string().min(1),
  reasonText: z.string().min(1).max(2000),
  evidenceDocumentIds: z.array(z.string()),
  addedById: z.string().min(1),
  addedAt: z.iso.datetime(),
  itemKind: z.enum(['tradeline', 'personal_info', 'inquiry', 'secondary_bureau']).optional(),
  itemId: z.string().min(1).optional(),
});
const normalizedTypedSelectionEntrySchema = legacySelectionEntrySchema.extend({
  bureaus: z.array(z.string().refine(isKnownBureauId).transform((value) => value as SpecificBureau)).min(1),
  itemId: z.string().min(1),
});
export const selectionEntrySchema = z.preprocess((value) => {
  if (!value || typeof value !== 'object') return value;
  const raw = value as Record<string, unknown>;
  if (raw.item_kind === undefined || raw.item_id === undefined) return value;
  const typed = normalizeTypedDisputeItem(value);
  if (!typed) return value;
  return {
    negativeItemId: typed.item_id,
    bureaus: [typed.bureau],
    reasonCode: typed.reason_code,
    reasonText: typed.reason_text,
    evidenceDocumentIds: typed.evidence_document_ids,
    addedById: typeof raw.addedById === 'string' ? raw.addedById : 'system',
    addedAt: typeof raw.addedAt === 'string' ? raw.addedAt : new Date(0).toISOString(),
    itemKind: typed.item_kind,
    itemId: typed.item_id,
  };
}, z.union([legacySelectionEntrySchema, normalizedTypedSelectionEntrySchema]));
export type SelectionEntry = z.infer<typeof selectionEntrySchema>;

/** Stored selection entries; invalid entries (and unreadable JSON) are dropped. */
export function parseSelection(json: string): SelectionEntry[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((value) => {
      const result = selectionEntrySchema.safeParse(value);
      return result.success ? [result.data] : [];
    });
  } catch {
    return [];
  }
}

type BureauFlags = { onTransunion: boolean; onExperian: boolean; onEquifax: boolean };
const reports = (item: BureauFlags, bureau: SpecificBureau) =>
  bureau === 'transunion' ? item.onTransunion : bureau === 'experian' ? item.onExperian : item.onEquifax;

const MESSAGES = {
  NOT_DISPUTABLE: 'This item is marked not disputing',
  NO_BUREAUS: 'Choose a bureau that reports this item',
  ALREADY_IN_ROUND: 'This item is already in the round for that bureau',
  OPEN_DISPUTE: 'This item already has an open dispute with that bureau',
} as const;

/** Why one bureau was refused, for the "Dispute this" panel (the route sends codes only per bureau). */
export const ROUND_REFUSAL_MESSAGES: Readonly<Record<RoundRefusal['code'], string>> = {
  NO_BUREAUS: 'This bureau does not report this item',
  ALREADY_IN_ROUND: MESSAGES.ALREADY_IN_ROUND,
  OPEN_DISPUTE: MESSAGES.OPEN_DISPUTE,
};

/** The next-round list as the tray and the "Dispute this" panel read it (camelCase, client-safe). */
export type NextRoundSummary = {
  cycleId: string;
  cycleNumber: number;
  counts: { items: number; letters: number };
  items: Array<{ negativeItemId: string; bureaus: SpecificBureau[]; reasonCode: string; reasonText: string; evidenceDocumentIds: string[] }>;
};

export type RoundRefusal = { bureau: SpecificBureau; code: 'NO_BUREAUS' | 'ALREADY_IN_ROUND' | 'OPEN_DISPUTE' };

export type AddToRoundInput = {
  item: { id: string; disposition: 'disputable' | 'not_disputing' } & BureauFlags;
  bureaus: readonly SpecificBureau[];
  reasonCode: string;
  reasonText: string;
  evidenceDocumentIds: string[];
  existingSelection: SelectionEntry[];
  openDisputes: Array<{
    negativeItemId: string | null;
    bureau: string;
    status: string | null;
    escalationPath?: string | null;
    disputeType?: string | null;
    methodology?: string | null;
    policyDecision?: string | null;
  }>;
  actorUserId: string;
  now: Date;
};

export type AddToRoundResult =
  | { ok: true; selection: SelectionEntry[]; added: SpecificBureau[]; refused: RoundRefusal[] }
  | { ok: false; code: 'NOT_DISPUTABLE' | RoundRefusal['code']; error: string; refused: RoundRefusal[] };

const isOpen = (status: string | null) => (OPEN_DISPUTE_STATUSES as readonly string[]).includes(status ?? '');

/**
 * Adds the item for every requested bureau it can, and reports each refused bureau. When none
 * is added, the result carries the first refusal's code in bureau order.
 */
export function decideAddToRound(input: AddToRoundInput): AddToRoundResult {
  if (input.item.disposition === 'not_disputing') return { ok: false, code: 'NOT_DISPUTABLE', error: MESSAGES.NOT_DISPUTABLE, refused: [] };
  const requested = BUREAUS.filter((bureau) => input.bureaus.includes(bureau));
  if (requested.length === 0) return { ok: false, code: 'NO_BUREAUS', error: MESSAGES.NO_BUREAUS, refused: [] };

  const existing = input.existingSelection.find((entry) => entry.negativeItemId === input.item.id);
  const added: SpecificBureau[] = [];
  const refused: RoundRefusal[] = [];
  for (const bureau of requested) {
    if (!reports(input.item, bureau)) refused.push({ bureau, code: 'NO_BUREAUS' });
    else if (existing?.bureaus.includes(bureau)) refused.push({ bureau, code: 'ALREADY_IN_ROUND' });
    else if (input.openDisputes.some((d) => d.negativeItemId === input.item.id && d.bureau === bureau && isOpen(d.status) && isBureauDispute(d))) refused.push({ bureau, code: 'OPEN_DISPUTE' });
    else added.push(bureau);
  }
  if (added.length === 0) {
    const code = refused[0].code;
    return { ok: false, code, error: MESSAGES[code], refused };
  }

  const selection = existing
    ? input.existingSelection.map((entry) => (entry === existing
      ? { ...entry, bureaus: (ALL_BUREAU_IDS as readonly string[] as readonly SpecificBureau[]).filter((bureau) => entry.bureaus.includes(bureau) || added.includes(bureau)) }
      : entry))
    : [...input.existingSelection, {
      negativeItemId: input.item.id,
      bureaus: added,
      reasonCode: input.reasonCode,
      reasonText: input.reasonText,
      evidenceDocumentIds: input.evidenceDocumentIds,
      addedById: input.actorUserId,
      addedAt: input.now.toISOString(),
    }];
  return { ok: true, selection, added, refused };
}

/** Removes the given bureaus of an item (or the whole item when `bureaus` is null); an entry left with no bureau goes. */
export function removeFromRound(selection: SelectionEntry[], negativeItemId: string, bureaus: readonly SpecificBureau[] | null): SelectionEntry[] {
  return selection.flatMap((entry) => {
    if (entry.negativeItemId !== negativeItemId) return [entry];
    if (bureaus === null) return [];
    const kept = entry.bureaus.filter((bureau) => !bureaus.includes(bureau));
    return kept.length === 0 ? [] : [{ ...entry, bureaus: kept }];
  });
}

/** Tray counts: items in the list, and letters = distinct bureaus across them. */
export function trayCounts(selection: SelectionEntry[]): { items: number; letters: number } {
  return { items: selection.length, letters: new Set(selection.flatMap((entry) => entry.bureaus)).size };
}
