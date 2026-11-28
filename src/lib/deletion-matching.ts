import { normalizeCreditor, tradelineMatchKey, type SpecificBureau } from '@/lib/tradeline-matching';

export interface MatchRow {
  id: string;
  bureau: string | null;
  creditorName: string;
  originalCreditor: string | null;
  accountNumber: string | null;
  accountType: string | null;
  accountStatus: string | null;
  dateOpened: Date | null;
  balance: number | null;
  /** True when this row carries a negative mark (collection, charge-off, late payments...). */
  isNegative: boolean;
}

export type DigitComparison = 'agree' | 'disagree' | 'unavailable';

const MIN_OVERLAP = 4;

/** Aligns both masked numbers from the right and compares only positions where both show a digit. */
export function compareMaskedDigits(a: string | null, b: string | null): DigitComparison {
  if (!a || !b) return 'unavailable';
  const left = a.replace(/\s|-/g, '');
  const right = b.replace(/\s|-/g, '');
  let overlap = 0;
  for (let offset = 1; offset <= Math.min(left.length, right.length); offset += 1) {
    const x = left[left.length - offset];
    const y = right[right.length - offset];
    if (!/\d/.test(x) || !/\d/.test(y)) continue;
    if (x !== y) return 'disagree';
    overlap += 1;
  }
  return overlap >= MIN_OVERLAP ? 'agree' : 'unavailable';
}

function monthIndex(date: Date | null): number | null {
  return date && !Number.isNaN(date.getTime()) ? date.getUTCFullYear() * 12 + date.getUTCMonth() : null;
}

function names(row: MatchRow): string[] {
  return [row.creditorName, row.originalCreditor].filter((name): name is string => Boolean(name)).map(normalizeCreditor).filter(Boolean);
}

function creditorAgrees(a: MatchRow, b: MatchRow): boolean {
  const right = names(b);
  return names(a).some((name) => right.includes(name));
}

function balanceClose(a: number | null, b: number | null): boolean | null {
  if (a === null || b === null || a <= 0) return null;
  return Math.abs(a - b) / a <= 0.1;
}

export interface MatchSignals {
  digits: DigitComparison;
  creditor: 'agree' | 'disagree';
  dateOpened: 'agree' | 'disagree' | 'unavailable';
  balanceWithin10Percent: boolean | null;
  score: number;
}

export const MATCH_THRESHOLDS = { present: 70, review: 25 } as const;

export function scoreCandidate(baseline: MatchRow, candidate: MatchRow): MatchSignals {
  const digits = compareMaskedDigits(baseline.accountNumber, candidate.accountNumber);
  const creditor = creditorAgrees(baseline, candidate) ? 'agree' : 'disagree';
  const a = monthIndex(baseline.dateOpened);
  const b = monthIndex(candidate.dateOpened);
  const dateOpened = a === null || b === null ? 'unavailable' : a === b ? 'agree' : 'disagree';
  const balanceWithin10Percent = balanceClose(baseline.balance, candidate.balance);

  let score = 0;
  if (digits === 'agree') score += 45;
  if (creditor === 'agree') score += 25;
  if (dateOpened === 'agree') score += 20;
  if (dateOpened === 'disagree') score -= 20;
  if (balanceWithin10Percent) score += 10;
  if (digits === 'disagree') score = 0;
  return { digits, creditor, dateOpened, balanceWithin10Percent, score: Math.max(0, Math.min(100, score)) };
}

export type DeletionClassification =
  | { kind: 'gone'; confidence: number; reason: 'no_candidate' }
  | { kind: 'uncertain'; confidence: number; reason: 'weak_candidate' | 'possible_transfer' | 'no_tradeline_identity'; candidateId: string | null; signals: MatchSignals | null }
  | { kind: 'present'; confidence: number; candidateId: string; signals: MatchSignals; stillNegative: boolean };

function isCollection(row: MatchRow): boolean {
  // A stated account type wins over status; status is only a fallback when the type is unknown.
  return row.accountType ? row.accountType === 'collection' : row.accountStatus === 'collection';
}

export function classifyDeletion(input: { baseline: MatchRow; bureau: SpecificBureau; newRows: MatchRow[] }): DeletionClassification {
  if (!tradelineMatchKey({ ...input.baseline, tradelineKey: null })) {
    return { kind: 'uncertain', confidence: 0, reason: 'no_tradeline_identity', candidateId: null, signals: null };
  }

  const sameBureau = input.newRows.filter((row) => row.bureau === input.bureau);
  const scored = sameBureau
    .map((row) => ({ row, signals: scoreCandidate(input.baseline, row) }))
    .sort((x, y) => y.signals.score - x.signals.score);
  const best = scored[0];

  if (best && best.signals.score >= MATCH_THRESHOLDS.present && best.signals.digits !== 'disagree') {
    return { kind: 'present', confidence: best.signals.score, candidateId: best.row.id, signals: best.signals, stillNegative: best.row.isNegative };
  }

  const transfer = sameBureau.find((row) => isCollection(row)
    && (
      (input.baseline.originalCreditor && row.originalCreditor && normalizeCreditor(row.originalCreditor) === normalizeCreditor(input.baseline.originalCreditor))
      || (input.baseline.originalCreditor && normalizeCreditor(row.creditorName) === normalizeCreditor(input.baseline.originalCreditor))
      || balanceClose(input.baseline.balance, row.balance) === true
    ));
  const transferCandidate = transfer ?? (best && isCollection(best.row) && best.signals.creditor === 'disagree' && best.signals.balanceWithin10Percent ? best.row : undefined);
  if (transferCandidate && isCollection(input.baseline)) {
    return { kind: 'uncertain', confidence: 50, reason: 'possible_transfer', candidateId: transferCandidate.id, signals: scoreCandidate(input.baseline, transferCandidate) };
  }

  if (best && best.signals.score >= MATCH_THRESHOLDS.review) {
    return { kind: 'uncertain', confidence: 100 - best.signals.score, reason: 'weak_candidate', candidateId: best.row.id, signals: best.signals };
  }

  return { kind: 'gone', confidence: best ? 100 - best.signals.score : 100, reason: 'no_candidate' };
}

export function tradelineIdentity(input: { bureau: SpecificBureau; row: MatchRow; negativeItemId: string }): { identity: string; computed: boolean } {
  const key = tradelineMatchKey({ ...input.row, tradelineKey: null });
  return key
    ? { identity: `${input.bureau}|${key}`, computed: true }
    : { identity: `${input.bureau}|item:${input.negativeItemId}`, computed: false };
}
