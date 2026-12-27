/**
 * Pure deletion matcher: no database access. Wrong charges are the main risk, so
 * every ambiguous case resolves to `uncertain` (staff review), never `gone`.
 *
 * Caller contract:
 * - `baseline` is the row from the report the dispute was filed against, for `bureau`.
 * - `newRows` is every tradeline parsed from the newer report. Rows are compared
 *   only when their bureau (trimmed, case-insensitive) equals `bureau`. Rows with a
 *   null or blank bureau cannot be ruled out, so a plausible one yields `uncertain`,
 *   never `present` and never an ignored `gone`.
 * - `isNegative` must reflect whether the new row still carries a negative mark.
 */
import type { DeletionChargeStatus } from '@/db/schema';
import type { ReviewReason } from '@/lib/deletion-review-reasons';
import { canonicalBureau, normalizeCreditor, tradelineMatchKey, type SpecificBureau } from '@/lib/tradeline-matching';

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
  const rawLeft = a.replace(/\s/g, '');
  const rawRight = b.replace(/\s/g, '');
  // Different dash layouts mean the masks are structured differently, so positions are unknown.
  const segments = (value: string) => value.split('-').map((part) => part.length).join(',');
  if (rawLeft.includes('-') !== rawRight.includes('-')) return 'unavailable';
  if (rawLeft.includes('-') && segments(rawLeft) !== segments(rawRight)) return 'unavailable';
  const left = rawLeft.replace(/-/g, '');
  const right = rawRight.replace(/-/g, '');
  // Right alignment is only meaningful for equal lengths or when both end in a revealed digit.
  if (left.length !== right.length && !(/\d$/.test(left) && /\d$/.test(right))) return 'unavailable';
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

const NOISE_WORDS = new Set([
  'inc', 'llc', 'corp', 'corporation', 'co', 'company', 'ltd', 'na', 'n', 'a', 'the', 'usa',
  'bank', 'credit', 'mgmt', 'management', 'services', 'service', 'group',
]);

/** Creditor name for matching only: drops legal suffixes and generic words so abbreviations line up. */
function matchName(name: string): string {
  const full = normalizeCreditor(name);
  const kept = full.split(' ').filter((word) => word && !NOISE_WORDS.has(word)).join(' ');
  return kept || full;
}

/** True when two readable creditor names normalize to the same non-empty matching name. */
export function sameCreditorName(a: string, b: string): boolean {
  const left = matchName(a);
  return Boolean(left) && left === matchName(b);
}

/** Loosely the same creditor: the same name, or the same leading word ("Midland Funding" and "Midland Credit Management"). */
function relatedCreditorName(a: string | null, b: string | null): boolean {
  // An unreadable name can't rule the account out, so staff are asked.
  if (a === null || b === null) return true;
  const lead = (name: string) => matchName(name).split(' ')[0];
  return sameCreditorName(a, b) || (lead(a).length >= 4 && lead(a) === lead(b));
}

/** Compares as deletion matching does, then falls back to the last four digits when only the mask layouts differ. */
function compareGuardDigits(a: string | null, b: string | null): DigitComparison {
  const compared = compareMaskedDigits(a, b);
  if (compared !== 'unavailable') return compared;
  const lastFour = (value: string | null) => /\d{4}$/.exec((value ?? '').replace(/[\s-]/g, ''))?.[0];
  const [left, right] = [lastFour(a), lastFour(b)];
  if (!left || !right) return 'unavailable';
  return left === right ? 'agree' : 'disagree';
}

/** Statuses that count as an existing accepted deletion charge for the duplicate-charge guard. */
export const DUPLICATE_GUARD_STATUSES = ['verified', 'invoiced', 'waived'] as const satisfies readonly DeletionChargeStatus[];

export interface DuplicateChargeCandidate {
  id: string;
  clientId: string;
  bureau: SpecificBureau;
  status: DeletionChargeStatus;
  disputeRound: number;
  /** Null when the stored name can't be decrypted. */
  creditorName: string | null;
  accountNumberMasked: string | null;
  detectedAt: Date;
}

export interface DuplicateChargeMatch {
  id: string;
  round: number;
  status: DeletionChargeStatus;
  creditorName: string | null;
  accountNumberMasked: string | null;
  detectedAt: Date;
  digits: 'agree' | 'unavailable';
}

/**
 * Finds already-accepted charges of the same client at the same bureau that look like the same account: matching
 * digits under any creditor name (a debt buyer reports under several), or a related name when digits can't be compared.
 * A wrong match only asks staff to confirm; a missed one could charge the client twice.
 * Callers must decrypt `creditorName` before calling; ciphertext must never be passed here.
 */
export function findPossibleDuplicateCharges(
  target: Pick<DuplicateChargeCandidate, 'id' | 'clientId' | 'bureau' | 'creditorName' | 'accountNumberMasked'>,
  others: readonly DuplicateChargeCandidate[],
): DuplicateChargeMatch[] {
  const targetBureau = canonicalBureau(target.bureau);
  if (!targetBureau) return [];
  const matches: DuplicateChargeMatch[] = [];
  for (const other of others) {
    if (other.id === target.id) continue;
    if (other.clientId !== target.clientId) continue;
    if (canonicalBureau(other.bureau) !== targetBureau) continue;
    if (!(DUPLICATE_GUARD_STATUSES as readonly DeletionChargeStatus[]).includes(other.status)) continue;
    const digits = compareGuardDigits(target.accountNumberMasked, other.accountNumberMasked);
    if (digits === 'disagree') continue;
    if (digits === 'unavailable' && !relatedCreditorName(target.creditorName, other.creditorName)) continue;
    matches.push({
      id: other.id,
      round: other.disputeRound,
      status: other.status,
      creditorName: other.creditorName,
      accountNumberMasked: other.accountNumberMasked,
      detectedAt: other.detectedAt,
      digits,
    });
  }
  return matches.sort((a, b) => Number(a.digits !== 'agree') - Number(b.digits !== 'agree'));
}

export function duplicateChargeMessage(matches: readonly DuplicateChargeMatch[]): string {
  const digitsConfirmed = matches.some((match) => match.digits === 'agree');
  return digitsConfirmed
    ? 'This client already has a deletion charge at this bureau with matching account digits. If this is the same account, reject this charge. If not, confirm it is a different account.'
    : 'This client already has a deletion charge for this creditor at this bureau, and the account numbers could not be compared. If this is the same account, reject this charge. If not, confirm it is a different account.';
}

function names(row: MatchRow): string[] {
  return [row.creditorName, row.originalCreditor].filter((name): name is string => Boolean(name)).map(matchName).filter(Boolean);
}

const KNOWN_BUREAUS: readonly string[] = ['transunion', 'experian', 'equifax'];

/** Canonical bureau, or null when missing or not exactly one of the three (e.g. 'EXP', 'Trans Union'). */
function bureauOf(row: MatchRow): string | null {
  const value = row.bureau?.trim().toLowerCase() ?? '';
  return KNOWN_BUREAUS.includes(value) ? value : null;
}

function creditorAgrees(a: MatchRow, b: MatchRow): boolean {
  const right = names(b);
  return names(a).some((name) => right.includes(name));
}

function balanceClose(a: number | null, b: number | null): boolean | null {
  if (a === null || b === null || !Number.isFinite(a) || !Number.isFinite(b) || a <= 0) return null;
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
  | { kind: 'uncertain'; confidence: number; reason: Extract<ReviewReason, 'weak_candidate' | 'possible_transfer' | 'no_tradeline_identity'>; candidateId: string | null; signals: MatchSignals | null }
  | { kind: 'present'; confidence: number; candidateId: string; signals: MatchSignals; stillNegative: boolean };

function isCollection(row: MatchRow): boolean {
  return [row.accountType, row.accountStatus].some((value) => value?.trim().toLowerCase().includes('collection'));
}

/** A date-only match is too weak to call present, but on a negative row it must not read as gone. */
export const NEGATIVE_REVIEW_FLOOR = 20;

type Scored = { row: MatchRow; signals: MatchSignals };

function needsReview(candidate: Scored): boolean {
  const { signals, row } = candidate;
  if (signals.digits === 'disagree') return false;
  return signals.score >= MATCH_THRESHOLDS.review
    || signals.creditor === 'agree'
    || (row.isNegative && signals.score >= NEGATIVE_REVIEW_FLOOR);
}

/**
 * Any collection under a collector the baseline does not name could be the debt sold on, whether or
 * not lineage or balance carry over, so it always goes to review.
 */
export function looksLikeTransfer(baseline: MatchRow, row: MatchRow): boolean {
  if (!isCollection(row)) return false;
  if (compareMaskedDigits(baseline.accountNumber, row.accountNumber) === 'agree') return false;
  return !names(baseline).includes(matchName(row.creditorName));
}

/** One differing digit, but creditor, month opened (within a month) and balance agree: probably a typo, never gone. */
function digitTypoLookalike(baseline: MatchRow, candidate: Scored): boolean {
  const { signals } = candidate;
  const a = monthIndex(baseline.dateOpened);
  const b = monthIndex(candidate.row.dateOpened);
  return signals.digits === 'disagree' && signals.creditor === 'agree'
    && a !== null && b !== null && Math.abs(a - b) <= 1
    && signals.balanceWithin10Percent === true;
}

export function classifyDeletion(input: { baseline: MatchRow; bureau: SpecificBureau; newRows: MatchRow[] }): DeletionClassification {
  if (!tradelineMatchKey({ ...input.baseline, tradelineKey: null })) {
    return { kind: 'uncertain', confidence: 0, reason: 'no_tradeline_identity', candidateId: null, signals: null };
  }

  const target = input.bureau.trim().toLowerCase();
  const score = (row: MatchRow): Scored => ({ row, signals: scoreCandidate(input.baseline, row) });
  const byScore = (x: Scored, y: Scored) => y.signals.score - x.signals.score;
  const sameBureau = input.newRows.filter((row) => bureauOf(row) === target);
  const unknownBureau = input.newRows.filter((row) => bureauOf(row) === null);
  const scored = sameBureau.map(score).sort(byScore);
  const best = scored[0];

  if (best && best.signals.score >= MATCH_THRESHOLDS.present && best.signals.digits !== 'disagree') {
    return { kind: 'present', confidence: best.signals.score, candidateId: best.row.id, signals: best.signals, stillNegative: best.row.isNegative };
  }

  const transfer = [...sameBureau, ...unknownBureau].find((row) => looksLikeTransfer(input.baseline, row));
  if (transfer) {
    return { kind: 'uncertain', confidence: 50, reason: 'possible_transfer', candidateId: transfer.id, signals: scoreCandidate(input.baseline, transfer) };
  }

  const review = scored.find((candidate) => needsReview(candidate) || digitTypoLookalike(input.baseline, candidate));
  if (review) {
    return { kind: 'uncertain', confidence: 100 - review.signals.score, reason: 'weak_candidate', candidateId: review.row.id, signals: review.signals };
  }

  const unknownReview = unknownBureau.map(score).sort(byScore).find((candidate) => needsReview(candidate) || digitTypoLookalike(input.baseline, candidate)
    || (candidate.signals.digits === 'agree' && candidate.signals.score >= MATCH_THRESHOLDS.review));
  if (unknownReview) {
    return { kind: 'uncertain', confidence: 100 - unknownReview.signals.score, reason: 'weak_candidate', candidateId: unknownReview.row.id, signals: unknownReview.signals };
  }

  return { kind: 'gone', confidence: best ? 100 - best.signals.score : 100, reason: 'no_candidate' };
}

export function tradelineIdentity(input: { bureau: SpecificBureau; row: MatchRow; negativeItemId: string }): { identity: string; computed: boolean } {
  const key = tradelineMatchKey({ ...input.row, tradelineKey: null });
  return key
    ? { identity: `${input.bureau}|${key}`, computed: true }
    : { identity: `${input.bureau}|item:${input.negativeItemId}`, computed: false };
}

/**
 * The identity a charge for this candidate is stored under, and whether these identities already hold one. Without a
 * computed identity the item id stands in, and one account can have several items, so each of them is looked up.
 */
export function candidateIdentity(candidate: { bureau: SpecificBureau; baseline: MatchRow; negativeItemId: string; siblingItemIds?: string[] }): { identity: string; computed: boolean; isIn: (identities: ReadonlySet<string>) => boolean } {
  const resolved = tradelineIdentity({ bureau: candidate.bureau, row: candidate.baseline, negativeItemId: candidate.negativeItemId });
  const keys = [resolved.identity, ...(candidate.siblingItemIds ?? []).map((id) => `${candidate.bureau}|item:${id}`)];
  return { ...resolved, isIn: (identities) => keys.some((key) => identities.has(key)) };
}

/**
 * Which letter earns the charge when several cover one account at one bureau (ADR 0006). Lower wins, then the earliest sent.
 * 0: billable. 1: sent before the terms were locked or a legacy invoice. 2: also answered before them.
 */
export function letterStanding(
  letter: { sentAt?: Date | null; responseReceivedAt?: Date | null },
  guards: { legacyCutoff: Date | null; termsLockedAt: Date | null },
): 0 | 1 | 2 {
  const { legacyCutoff, termsLockedAt } = guards;
  const before = (at: Date | null | undefined) =>
    !at || !termsLockedAt || at.getTime() < termsLockedAt.getTime() || Boolean(legacyCutoff && at.getTime() <= legacyCutoff.getTime());
  if (letter.responseReceivedAt && before(letter.responseReceivedAt)) return 2;
  return before(letter.sentAt) ? 1 : 0;
}

/** Sort order for letters that could earn the same charge. */
export function compareLetters(
  a: { sentAt?: Date | null; responseReceivedAt?: Date | null; round: number | null },
  b: { sentAt?: Date | null; responseReceivedAt?: Date | null; round: number | null },
  guards: { legacyCutoff: Date | null; termsLockedAt: Date | null },
): number {
  const sent = (at: Date | null | undefined) => at?.getTime() ?? Number.MAX_SAFE_INTEGER;
  return letterStanding(a, guards) - letterStanding(b, guards) || sent(a.sentAt) - sent(b.sentAt) || (a.round ?? Number.MAX_SAFE_INTEGER) - (b.round ?? Number.MAX_SAFE_INTEGER);
}

type LetterCandidate = {
  disputeId: string;
  bureau: SpecificBureau;
  baseline: MatchRow;
  negativeItemId: string;
  siblingItemIds?: string[];
  baselineReportDate: Date | null;
  disputeSentAt: Date | null;
  disputeResponseReceivedAt: Date | null;
  disputeRound: number;
  answeredDeleted?: boolean;
  joinedWithoutKey?: boolean;
};

export const letterOf = (entry: LetterCandidate) => ({ sentAt: entry.disputeSentAt, responseReceivedAt: entry.disputeResponseReceivedAt, round: entry.disputeRound });

/**
 * A letter sent after an earlier one was answered "deleted" did not cause that removal, so it never takes its charge
 * (ADR 0006). When the later letter's own report is newer than that answer, the account was still listed: any removal
 * after it is a new one, which the later letter can have caused. An earlier letter that cannot earn the charge itself
 * never blocks a later one: its report has no date, its dates are crossed, or it was only matched to this row by likeness.
 */
export function sentAfterRemoval(letter: LetterCandidate, all: LetterCandidate[], guards: Parameters<typeof letterStanding>[1]): boolean {
  const sentAt = letter.disputeSentAt;
  if (!sentAt) return false;
  const { identity } = candidateIdentity(letter);
  return all.some((other) => {
    const removedAt = other.disputeResponseReceivedAt;
    if (other.joinedWithoutKey || !other.baselineReportDate || !other.disputeSentAt || !removedAt || other.disputeSentAt > removedAt) return false;
    return Boolean(other.answeredDeleted && other.disputeId !== letter.disputeId && sentAt > removedAt
      && !(letter.baselineReportDate && letter.baselineReportDate > removedAt)
      && letterStanding(letterOf(other), guards) < 2 && candidateIdentity(other).identity === identity);
  });
}
