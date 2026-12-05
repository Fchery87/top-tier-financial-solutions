import type { CorrectionField } from '@/db/schema';
import { columnFor, readField, writeField } from '@/lib/report-view/correction-fields';

export interface CorrectionRecord { field: CorrectionField; originalValue: string | null; correctedValue: string | null; reason: string; createdById: string | null; createdAt: Date; supersededAt: Date | null }

export function liveCorrections(records: CorrectionRecord[]): CorrectionRecord[] {
  return records.filter((record) => record.supersededAt === null);
}

/**
 * Pure: returns a new effective row and never mutates the input. Callers must
 * pass decrypted rows (decryptCreditAccountData / decryptNegativeItemData).
 */
export function applyCorrections<T>(kind: 'credit_account' | 'negative_item', row: T, records: CorrectionRecord[]): { row: T; corrected: CorrectionField[] } {
  let effective = row;
  const corrected: CorrectionField[] = [];
  const newestFirst = liveCorrections(records).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const seen = new Set<CorrectionField>();
  for (const record of newestFirst) {
    if (seen.has(record.field) || !columnFor(kind, record.field)) continue;
    seen.add(record.field);
    if (record.correctedValue === readField(kind, row as unknown as Record<string, unknown>, record.field)) continue;
    effective = writeField(kind, effective, record.field, record.correctedValue);
    corrected.push(record.field);
  }
  return { row: effective, corrected };
}
