import { z } from 'zod';

export const DISPUTE_ITEM_KINDS = ['tradeline', 'personal_info', 'inquiry', 'secondary_bureau'] as const;
export type DisputeItemKind = (typeof DISPUTE_ITEM_KINDS)[number];

export const SECONDARY_BUREAU_IDS = [
  'lexisnexis', 'innovis', 'sagestream', 'ars', 'corelogic', 'chexsystems', 'ews',
] as const;
export type SecondaryBureauId = (typeof SECONDARY_BUREAU_IDS)[number];
/** Short names for pickers and filters, client-safe; letter names and addresses come from the dispute config. */
export const SECONDARY_BUREAU_LABELS: Record<SecondaryBureauId, string> = {
  lexisnexis: 'LexisNexis', innovis: 'Innovis', sagestream: 'SageStream', ars: 'ARS',
  corelogic: 'CoreLogic', chexsystems: 'ChexSystems', ews: 'Early Warning Services',
};

export const BIG_THREE_BUREAU_IDS = ['transunion', 'experian', 'equifax'] as const;
export const ALL_BUREAU_IDS = [...BIG_THREE_BUREAU_IDS, ...SECONDARY_BUREAU_IDS] as const;

export const typedDisputeItemSchema = z.object({
  item_kind: z.enum(DISPUTE_ITEM_KINDS),
  item_id: z.string().min(1),
  bureau: z.enum(ALL_BUREAU_IDS),
  reason_code: z.string().min(1),
  reason_text: z.string().min(1).max(2000),
  evidence_document_ids: z.array(z.string()).default([]),
});
export type TypedDisputeItem = z.infer<typeof typedDisputeItemSchema>;

export function isSecondaryBureauId(value: string): value is SecondaryBureauId {
  return (SECONDARY_BUREAU_IDS as readonly string[]).includes(value);
}

export function isKnownBureauId(value: string): boolean {
  return (ALL_BUREAU_IDS as readonly string[]).includes(value);
}

/** Converts the legacy cycle shape into the canonical typed selection shape. */
export function normalizeTypedDisputeItem(value: unknown): TypedDisputeItem | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const itemKind = raw.item_kind ?? raw.itemKind ?? (raw.negativeItemId ? 'tradeline' : undefined);
  const itemId = raw.item_id ?? raw.itemId ?? raw.negativeItemId;
  const bureau = raw.bureau ?? (Array.isArray(raw.bureaus) ? raw.bureaus[0] : undefined);
  const reasonCode = raw.reason_code ?? raw.reasonCode;
  const reasonText = raw.reason_text ?? raw.reasonText;
  const parsed = typedDisputeItemSchema.safeParse({
    item_kind: itemKind,
    item_id: itemId,
    bureau,
    reason_code: reasonCode,
    reason_text: reasonText,
    evidence_document_ids: raw.evidence_document_ids ?? raw.evidenceDocumentIds ?? [],
  });
  return parsed.success ? parsed.data : null;
}
