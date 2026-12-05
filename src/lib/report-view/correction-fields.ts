import { negativeItemTypeEnum, type CorrectionField } from '@/db/schema';

type Kind = 'credit_account' | 'negative_item';
type Format = 'text' | 'optional_text' | 'account_number' | 'item_type' | 'cents' | 'date' | 'boolean';

const SPEC: Record<CorrectionField, { format: Format; columns: Partial<Record<Kind, string>> }> = {
  creditor_name: { format: 'text', columns: { credit_account: 'creditorName', negative_item: 'creditorName' } },
  original_creditor: { format: 'optional_text', columns: { credit_account: 'originalCreditor', negative_item: 'originalCreditor' } },
  account_number: { format: 'account_number', columns: { credit_account: 'accountNumber' } },
  item_type: { format: 'item_type', columns: { negative_item: 'itemType' } },
  // Stored unit is cents (parsers use Math.round(n * 100)).
  balance: { format: 'cents', columns: { credit_account: 'balance', negative_item: 'amount' } },
  date_opened: { format: 'date', columns: { credit_account: 'dateOpened' } },
  date_of_first_delinquency: { format: 'date', columns: { credit_account: 'dateOfFirstDelinquency', negative_item: 'dateOfFirstDelinquency' } },
  on_transunion: { format: 'boolean', columns: { negative_item: 'onTransunion' } },
  on_experian: { format: 'boolean', columns: { negative_item: 'onExperian' } },
  on_equifax: { format: 'boolean', columns: { negative_item: 'onEquifax' } },
};

export const CORRECTION_FIELDS = Object.keys(SPEC) as CorrectionField[];
export const MATCHING_FIELDS: readonly CorrectionField[] = ['account_number', 'creditor_name', 'original_creditor', 'date_opened'];

export function isCorrectionField(field: string): field is CorrectionField {
  return Object.prototype.hasOwnProperty.call(SPEC, field);
}

export function fieldsFor(kind: Kind): readonly CorrectionField[] {
  return CORRECTION_FIELDS.filter((field) => SPEC[field].columns[kind]);
}

export function columnFor(kind: Kind, field: CorrectionField): string | null {
  return isCorrectionField(field) ? SPEC[field].columns[kind] ?? null : null;
}

// negative_items.amount is a Postgres integer.
const MAX_CENTS = 2147483647;

const invalid = (error: string) => ({ ok: false as const, code: 'INVALID_VALUE' as const, error });

export function validateCorrectionValue(
  field: CorrectionField,
  raw: string | null,
): { ok: true; value: string | null } | { ok: false; code: 'INVALID_VALUE'; error: string } {
  const value = raw === null ? null : raw.trim();
  switch (SPEC[field].format) {
    case 'text':
      return value && value.length <= 120 ? { ok: true as const, value } : invalid('Enter a name up to 120 characters');
    case 'optional_text':
      if (!value) return { ok: true as const, value: null };
      return value.length <= 120 ? { ok: true as const, value } : invalid('Enter a name up to 120 characters');
    case 'account_number':
      return value && /^[0-9*Xx-]{4,30}$/.test(value) ? { ok: true as const, value } : invalid('Use 4 to 30 digits, with * or X for masked digits');
    case 'item_type':
      return value && (negativeItemTypeEnum.enumValues as readonly string[]).includes(value) ? { ok: true as const, value } : invalid('Choose an item type from the list');
    case 'cents': {
      if (!value || !/^\d+$/.test(value)) return invalid('Enter a whole, non-negative amount');
      const normalized = value.replace(/^0+(?=\d)/, '');
      return normalized.length <= 10 && Number(normalized) <= MAX_CENTS ? { ok: true as const, value: normalized } : invalid('That amount is too large');
    }
    case 'date': {
      if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return invalid('Use the date format YYYY-MM-DD');
      const date = new Date(`${value}T00:00:00Z`);
      return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value) ? { ok: true as const, value } : invalid('That date does not exist');
    }
    case 'boolean':
      return value === 'true' || value === 'false' ? { ok: true as const, value } : invalid('Use true or false');
  }
}

// Callers must pass decrypted rows (see decryptCreditAccountData / decryptNegativeItemData).
export function readField(kind: Kind, row: Record<string, unknown>, field: CorrectionField): string | null {
  const column = columnFor(kind, field);
  if (!column) return null;
  const value = row[column];
  if (value === null || value === undefined) return SPEC[field].format === 'boolean' ? 'false' : null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}

export function writeField<T>(kind: Kind, row: T, field: CorrectionField, value: string | null): T {
  const column = columnFor(kind, field);
  if (!column) return row;
  const format = SPEC[field].format;
  const typed = value === null ? null
    : format === 'cents' ? Number(value)
    : format === 'date' ? new Date(`${value}T00:00:00Z`)
    : format === 'boolean' ? value === 'true'
    : value;
  return { ...row, [column]: typed };
}
