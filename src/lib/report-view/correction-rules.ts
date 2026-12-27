import { z } from 'zod';
import { negativeItemTypeEnum } from '@/db/schema';
import { fieldsFor, isCorrectionField, validateCorrectionValue } from '@/lib/report-view/correction-fields';
import { noEncryptedInput } from '@/lib/request-validation';

export type CorrectionRefusalCode = 'FIELD_NOT_ALLOWED' | 'INVALID_VALUE' | 'REASON_REQUIRED' | 'NO_CHANGE';

export const REASON_MAX_LENGTH = 500;

// '' and null mean the same thing for optional text fields.
const comparable = (value: string | null) => (value === '' ? null : value);

export function decideCorrection(input: {
  kind: 'credit_account' | 'negative_item';
  field: string;
  currentLive: { correctedValue: string | null } | null;
  originalValue: string | null;
  rawValue: string | null;
  reason: string;
}):
  | { ok: true; value: string | null; supersede: boolean }
  | { ok: false; code: CorrectionRefusalCode; error: string } {
  if (!isCorrectionField(input.field) || !fieldsFor(input.kind).includes(input.field)) {
    return { ok: false, code: 'FIELD_NOT_ALLOWED', error: 'This field cannot be corrected' };
  }
  const reason = input.reason.trim();
  if (!reason || reason.length > REASON_MAX_LENGTH) {
    return { ok: false, code: 'REASON_REQUIRED', error: `Say why this value is wrong (1 to ${REASON_MAX_LENGTH} characters)` };
  }
  const validated = validateCorrectionValue(input.field, input.rawValue);
  if (!validated.ok) return validated;
  const effectiveNow = input.currentLive ? input.currentLive.correctedValue : input.originalValue;
  if (comparable(validated.value) === comparable(effectiveNow)) {
    return { ok: false, code: 'NO_CHANGE', error: 'That is already the value shown' };
  }
  return { ok: true, value: validated.value, supersede: input.currentLive !== null };
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const manualItemSchema = z.object({
  creditReportId: z.string().min(1),
  creditAccountId: z.string().min(1).nullish(),
  creditorName: noEncryptedInput(z.string().trim().min(1).max(120)),
  originalCreditor: noEncryptedInput(z.string().trim().max(120).nullish()),
  itemType: z.enum(negativeItemTypeEnum.enumValues),
  amount: z.number().int().nonnegative().max(2147483647).nullish(),
  dateOfFirstDelinquency: isoDate.nullish(),
  onTransunion: z.boolean(),
  onExperian: z.boolean(),
  onEquifax: z.boolean(),
  reason: noEncryptedInput(z.string().trim().min(1).max(REASON_MAX_LENGTH)),
}).strict().refine((value) => value.onTransunion || value.onExperian || value.onEquifax, { message: 'Choose at least one bureau', path: ['onTransunion'] });

export type ManualItemInput = z.infer<typeof manualItemSchema>;

export const dispositionSchema = z.object({
  disposition: z.enum(['disputable', 'not_disputing']),
  reason: noEncryptedInput(z.string().trim().max(REASON_MAX_LENGTH).nullish()),
}).strict().refine((value) => value.disposition === 'disputable' || Boolean(value.reason), { message: 'Say why this item is not being disputed', path: ['reason'] });
