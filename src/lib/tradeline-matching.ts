export type SpecificBureau = 'transunion' | 'experian' | 'equifax';

export interface BureauTradeline {
  bureau: string | null;
  tradelineKey: string | null;
  creditorName: string;
  accountNumber: string | null;
  /** The stored number cannot be read, which is not the same as a report that shows none. */
  accountNumberUnreadable?: boolean;
  dateOpened: Date | null;
}

export const numberUnreadable = (row: Pick<BureauTradeline, 'accountNumber' | 'accountNumberUnreadable'>) => row.accountNumberUnreadable === true || row.accountNumber?.trim() === '[decryption-failed]';

const SPECIFIC_BUREAUS: readonly string[] = ['transunion', 'experian', 'equifax'];

function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function normalizeCreditor(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * The account a row belongs to. A combined report's own grouping wins. Otherwise
 * the last four visible digits plus the month opened, or the creditor plus the
 * month opened when the number is fully masked. No month opened, no match.
 * An unreadable number never falls back to the creditor: its digits could show a different account.
 */
export function tradelineMatchKey(row: BureauTradeline): string | null {
  if (row.tradelineKey) return `key:${row.tradelineKey}`;
  if (!row.dateOpened || Number.isNaN(row.dateOpened.getTime())) return null;
  if (numberUnreadable(row)) return null;
  const digits = (row.accountNumber ?? '').replace(/\D/g, '');
  const opened = monthKey(row.dateOpened);
  return digits.length >= 4
    ? `digits:${digits.slice(-4)}|${opened}`
    : `creditor:${normalizeCreditor(row.creditorName)}|${opened}`;
}

/**
 * The bureau and month of a row that cannot be matched because its number is unreadable, else null. Such a row may be any
 * account of that bureau and month, so an absence or a unique match there is not certain.
 */
export function unmatchableAt(row: BureauTradeline): string | null {
  if (row.tradelineKey || !numberUnreadable(row) || !row.bureau) return null;
  return openedAt(row.bureau, row);
}

/** The bureau and month opened, comparable with unmatchableAt; null when the month is missing. */
export function openedAt(bureau: string, row: Pick<BureauTradeline, 'dateOpened'>): string | null {
  return row.dateOpened && !Number.isNaN(row.dateOpened.getTime()) ? `${bureau}|${monthKey(row.dateOpened)}` : null;
}

/**
 * Groups rows that are the same account on different bureaus. A group with two
 * rows from one bureau is ambiguous and dropped, so a bad match never produces a
 * Cross-Bureau Mismatch. A row that may be a second one, but cannot be read, counts as one.
 */
export function groupAcrossBureaus<T extends BureauTradeline>(rows: T[]): Array<Map<SpecificBureau, T>> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.bureau || !SPECIFIC_BUREAUS.includes(row.bureau)) continue;
    const key = tradelineMatchKey(row);
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }

  const unmatchable = new Set(rows.map(unmatchableAt).filter(Boolean));
  const result: Array<Map<SpecificBureau, T>> = [];
  for (const group of groups.values()) {
    const byBureau = new Map<SpecificBureau, T>();
    let ambiguous = false;
    for (const row of group) {
      const bureau = row.bureau as SpecificBureau;
      if (byBureau.has(bureau) || (!row.tradelineKey && unmatchable.has(openedAt(bureau, row)))) ambiguous = true;
      byBureau.set(bureau, row);
    }
    if (!ambiguous && byBureau.size >= 2) result.push(byBureau);
  }
  return result;
}

/** Trimmed, lower-cased bureau, or null when missing. Shared by the coverage rule and its callers. */
export function canonicalBureau(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase() ?? '';
  return normalized || null;
}

/**
 * The coverage rule: a report speaks for a bureau only when it is for that bureau (or combined)
 * and parsed at least one row for it. A report with no rows for the bureau covers nothing.
 */
export function reportCoversBureau(
  reportBureau: string | null,
  bureau: SpecificBureau,
  rows: ReadonlyArray<{ bureau: string | null }>,
): boolean {
  const reportScope = canonicalBureau(reportBureau);
  if (!reportScope) return false;
  if (reportScope !== 'combined' && reportScope !== bureau) return false;
  return rows.some((row) => canonicalBureau(row.bureau) === bureau);
}
