import { randomUUID } from 'crypto';
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { clientFeeTerms, creditAccounts, creditReports, deletionCharges, disputes, invoiceLineItems, invoices, negativeItems, paymentAuditLog, serviceEngagements } from '@/db/schema';
import type { NegativeItemType } from '@/db/schema';
import { maskAccountNumber } from '@/lib/account-mask';
import { CLIENT_CANCELLATION_CLOSURE_REASON } from '@/lib/billing-readiness';
import { loadLockedPrices } from '@/lib/client-fee-terms-store';
import { encryptChargeCreditor, encryptMatchSignals, readOptionalText } from '@/lib/db-encryption';
import { snapshotItemIds } from '@/lib/disputes/dunning-notice';
import { isCompanyDispute } from '@/lib/dispute-policy-decision';
import { isHeldReparse } from '@/lib/report-hold';
import { BillingEvidenceError, billingIdentity, billingOptionalIdentity, lockBillingEvidence, reportVersion } from '@/lib/billing-evidence';
import { candidateIdentity, classifyDeletion, compareLetters, compareMaskedDigits, sentAfterRemoval, type MatchRow } from '@/lib/deletion-matching';
import type { ReviewReason } from '@/lib/deletion-review-reasons';
import { buildTypeChoices } from '@/lib/deletion-type-choices';
import { deletionPriceFor, type FeePrices } from '@/lib/fee-terms';
import { MATCHING_FIELDS } from '@/lib/report-view/correction-fields';
import { liveCorrections, type CorrectionRecord } from '@/lib/report-view/corrections';
import { loadLiveCorrections } from '@/lib/report-view/effective-items';
import { logServerEvent } from '@/lib/server-logger';
import { reportCoversBureau, tradelineMatchKey, type SpecificBureau } from '@/lib/tradeline-matching';

export interface DetectionCandidate {
  negativeItemId: string;
  disputeId: string;
  disputeRound: number;
  bureau: SpecificBureau;
  itemType: NegativeItemType;
  baselineReportId: string;
  baselineVersion?: string;
  baseline: MatchRow;
  baselineReportDate: Date | null;
  disputeSentAt: Date | null;
  disputeResponseReceivedAt: Date | null;
  /** The dispute covers only this account and bureau and was recorded as answered "deleted", so the answer is about it. */
  answeredDeleted?: boolean;
  /**
   * A staff-added item with no parsed account behind it: its baseline is the item's own values,
   * so a charge for it always needs review.
   */
  manual?: boolean;
  /** Every stored item of this account on the baseline report; an older charge may be recorded against any of them. */
  siblingItemIds?: string[];
  /** This bureau reported the account, but no stored item says it was negative there, so staff must check the charge. */
  notNegativeAtBureau?: boolean;
  /** Distinct negative item types for this account at this bureau, in stored order; set only when more than one. */
  itemTypes?: NegativeItemType[];
  /** The report has no grouping key, and this bureau's row only looks like the disputed account, so staff must check it. */
  joinedWithoutKey?: boolean;
}

export interface DetectionFacts {
  proofReport: { id: string; bureau: string | null; parseStatus: string | null; parserReviewStatus: string | null; reportDate: Date | null };
  proofRows: MatchRow[];
  candidates: DetectionCandidate[];
  existingIdentities: Set<string>;
  /** The part of `existingIdentities` blocked only by a rejection whose saved reason cannot be read (see unreadableRejections). */
  unreadableIdentities?: Set<string>;
  prices: FeePrices | null;
  /** Bureaus a newer approved report already covers; this report must not decide them. */
  supersededBureaus: Set<string>;
  /**
   * Live billing guards. Null on the backfill path, which exists for exactly the disputes these
   * guards keep out of automatic billing.
   */
  guards: LiveBillingGuards | null;
  /**
   * Staff corrections keyed by the candidate's baseline row id. Matching never reads them; they are
   * only recorded as evidence in match_signals. Absent means none.
   */
  corrections?: Record<string, CorrectionRecord[]>;
}

export interface LiveBillingGuards {
  /** Issue date of the engagement's latest non-void legacy flat-fee invoice. */
  legacyCutoff: Date | null;
  /** When the current fee terms were locked; null when unknown (everything is then treated as pre-terms). */
  termsLockedAt: Date | null;
}

export type PlannedCharge = DetectionCandidate & {
  tradelineIdentity: string;
  status: 'detected' | 'needs_review';
  amountCents: number;
  matchConfidence: number;
  matchSignals: string;
};

export type SkipReason =
  | 'bureau_not_covered' | 'report_not_approved' | 'still_present' | 'already_charged' | 'fee_terms_not_locked'
  | 'proof_report_undated' | 'baseline_undated' | 'dispute_not_sent' | 'proof_not_newer'
  | 'superseded_by_newer_report' | 'baseline_row_not_found' | 'proof_report_not_approved'
  | 'covered_by_legacy_invoice' | 'before_terms_locked' | 'engagement_cancelled' | 'baseline_report_under_review'
  | 'missing_send_date' | 'billing_evidence_unreadable';

/** `bureau` is null when a letter to a company was skipped before its bureaus were worked out. */
export type DetectionSkip = { negativeItemId: string; bureau: SpecificBureau | null; reason: SkipReason };

export interface DetectionPlan {
  charges: PlannedCharge[];
  skipped: DetectionSkip[];
}

const SPECIFIC: readonly SpecificBureau[] = ['transunion', 'experian', 'equifax'];

export type CorrectionSignal = { field: string; original: string | null; corrected: string | null; reason: string; at: string };

/** Live corrections to matching fields, as recorded in match_signals.corrections (evidence only). */
export function correctionSignals(records: CorrectionRecord[] | undefined): CorrectionSignal[] {
  return liveCorrections(records ?? [])
    .filter((record) => MATCHING_FIELDS.includes(record.field))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .map((record) => ({ field: record.field, original: record.originalValue, corrected: record.correctedValue, reason: record.reason, at: record.createdAt.toISOString() }));
}

const correctionsEntry = (records: CorrectionRecord[] | undefined) => {
  const corrections = correctionSignals(records);
  return corrections.length > 0 ? { corrections } : {};
};

function canonicalBureau(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase() ?? '';
  return normalized || null;
}

/** A report can only prove absence on a bureau it covers (see reportCoversBureau). */
export function covers(reportBureau: string | null, bureau: SpecificBureau, rows: MatchRow[]): boolean {
  return reportCoversBureau(reportBureau, bureau, rows);
}

export function planDetection(facts: DetectionFacts): DetectionPlan {
  const plan: DetectionPlan = { charges: [], skipped: [] };
  const approved = facts.proofReport.parseStatus === 'completed' && facts.proofReport.parserReviewStatus === 'approved';
  // Several letters can cover one account at one bureau. The first that can be billed claims it, but one sent before the
  // terms gives way to one sent after, and one matched to the account only by likeness gives way to any that names it.
  const planned = new Map<string, { charge: PlannedCharge; rank: 0 | 1 | 2 }>();

  const { guards } = facts;
  const settled = new Set([...facts.existingIdentities].filter((identity) => !facts.unreadableIdentities?.has(identity)));
  const candidates = guards ? facts.candidates.filter((entry) => !sentAfterRemoval(entry, facts.candidates, guards)) : facts.candidates;
  for (const candidate of candidates) {
    const skip = (reason: DetectionPlan['skipped'][number]['reason']) =>
      plan.skipped.push({ negativeItemId: candidate.negativeItemId, bureau: candidate.bureau, reason });

    if (!approved) { skip('report_not_approved'); continue; }
    const proofTime = facts.proofReport.reportDate?.getTime();
    if (proofTime === undefined || Number.isNaN(proofTime)) { skip('proof_report_undated'); continue; }
    if (!covers(facts.proofReport.bureau, candidate.bureau, facts.proofRows)) { skip('bureau_not_covered'); continue; }
    if (facts.supersededBureaus.has(candidate.bureau)) { skip('superseded_by_newer_report'); continue; }
    const baselineTime = candidate.baselineReportDate?.getTime();
    if (baselineTime === undefined || Number.isNaN(baselineTime)) { skip('baseline_undated'); continue; }
    const sentTime = candidate.disputeSentAt?.getTime();
    if (sentTime === undefined || Number.isNaN(sentTime)) { skip('dispute_not_sent'); continue; }
    let preTerms = false;
    if (guards) {
      const { legacyCutoff, termsLockedAt } = guards;
      const responded = candidate.disputeResponseReceivedAt?.getTime();
      if (responded !== undefined && !Number.isNaN(responded)) {
        // Answered before the latest legacy invoice or before the terms existed: the backfill path owns it.
        if (legacyCutoff && responded <= legacyCutoff.getTime()) { skip('covered_by_legacy_invoice'); continue; }
        if (!termsLockedAt || responded < termsLockedAt.getTime()) { skip('before_terms_locked'); continue; }
      }
      // Sent before the terms (or before a legacy invoice) with no response yet: billable only after staff verify.
      preTerms = !termsLockedAt || sentTime < termsLockedAt.getTime() || Boolean(legacyCutoff && sentTime <= legacyCutoff.getTime());
    }
    // The pull must postdate both the report the dispute was filed against and the dispute being sent.
    if (proofTime <= Math.max(baselineTime, sentTime)) { skip('proof_not_newer'); continue; }
    if (!facts.prices) { skip('fee_terms_not_locked'); continue; }
    const amountCents = deletionPriceFor(facts.prices, candidate.itemType);
    if (!Number.isInteger(amountCents) || amountCents <= 0) { skip('fee_terms_not_locked'); continue; }
    const typeChoices = buildTypeChoices(candidate.itemTypes, facts.prices);
    if (typeChoices === 'invalid_price') { skip('fee_terms_not_locked'); continue; }

    const { identity, computed, isIn } = candidateIdentity(candidate);
    const claimed = planned.get(identity);
    const joined = candidate.joinedWithoutKey === true;
    const rank = joined ? 2 : preTerms ? 1 : 0;
    if (isIn(settled) || (claimed && rank >= claimed.rank)) { skip('already_charged'); continue; }

    // Coverage is established above, so only the rows for this bureau's report are compared.
    const result = classifyDeletion({ baseline: candidate.baseline, bureau: candidate.bureau, newRows: facts.proofRows });
    if (result.kind === 'present') { skip('still_present'); continue; }
    // It is gone, but whether staff ruled it out or it was only reinserted cannot be read: never billed, never silent.
    if (isIn(facts.existingIdentities)) { skip('billing_evidence_unreadable'); continue; }

    const manual = candidate.manual === true;
    const notNegative = candidate.notNegativeAtBureau === true;
    const typesDisagree = typeChoices !== null;
    const detected = result.kind === 'gone' && computed && !preTerms && !manual && !notNegative && !typesDisagree && !joined;
    // The last reason is the one shown; the one before it is kept as evidence.
    const reviewReasons: ReviewReason[] = [
      ...(result.kind === 'gone' && !computed ? ['no_tradeline_identity' as const] : []),
      ...(preTerms ? ['pre_terms_dispute' as const] : []),
      ...(notNegative ? ['not_negative_at_bureau' as const] : []),
      ...(typesDisagree ? ['item_types_disagree' as const] : []),
      // A manual item has no parsed baseline; its own values stand in, so staff must check it.
      ...(manual ? ['manual_item' as const] : []),
      ...(joined ? ['joined_without_key' as const] : []),
    ];
    const [priorReviewReason, reviewReason] = [reviewReasons.at(-2), reviewReasons.at(-1)];
    planned.set(identity, { rank, charge: {
      ...candidate,
      tradelineIdentity: identity,
      status: detected ? 'detected' : 'needs_review',
      amountCents,
      matchConfidence: result.confidence,
      matchSignals: JSON.stringify({
        ...result,
        ...(priorReviewReason ? { priorReviewReason } : {}),
        ...(reviewReason ? { reviewReason } : {}),
        ...(typeChoices ? { typeChoices } : {}),
        proofReportId: facts.proofReport.id,
        accountNumberCompared: candidate.baseline.accountNumber,
        ...correctionsEntry(facts.corrections?.[candidate.baseline.id]),
      }),
    } });
  }
  plan.charges = [...planned.values()].map((entry) => entry.charge);
  // A letter that could not be billed is not worth reporting when another letter billed the same account and bureau.
  const billed = new Set(plan.charges.map((charge) => `${charge.bureau}|${charge.negativeItemId}`));
  plan.skipped = uniqueSkips(plan.skipped.filter((skip) => !billed.has(`${skip.bureau}|${skip.negativeItemId}`)));
  return plan;
}

/** Leaves out what a checked candidate for the same account and bureau already answers. A held baseline always stays: it drives the retry. */
export function withoutAnswered(skips: DetectionSkip[], answered: DetectionCandidate[]): DetectionSkip[] {
  const covered = new Set(answered.flatMap((entry) => [entry.negativeItemId, ...(entry.siblingItemIds ?? [])].map((id) => `${entry.bureau}|${id}`)));
  return skips.filter((skip) => skip.reason === 'baseline_report_under_review' || !covered.has(`${skip.bureau}|${skip.negativeItemId}`));
}

const uniqueSkips = (skips: DetectionSkip[]) => [...new Map(skips.map((skip) => [`${skip.negativeItemId}|${skip.bureau}|${skip.reason}`, skip])).values()];

const LATE_PAYMENT = /(^|[^0-9])(30|60|90|120|150|180)([^0-9]|$)|late|delinquent/i;

/** True when an account row carries a negative mark: collection, charge-off, or a late payment status. */
export function isNegativeAccountRow(row: { accountStatus: string | null; accountType: string | null; paymentStatus: string | null }): boolean {
  const status = row.accountStatus?.trim().toLowerCase() ?? '';
  const type = row.accountType?.trim().toLowerCase() ?? '';
  if (status === 'collection' || status === 'charge_off' || type === 'collection') return true;
  return LATE_PAYMENT.test(row.paymentStatus ?? '');
}

type AccountRow = typeof creditAccounts.$inferSelect;

type SelectedAccount = Parameters<typeof toMatchRow>[0] & { tradelineKey: string | null };

function toMatchRow(row: Pick<AccountRow, 'id' | 'bureau' | 'creditorName' | 'originalCreditor' | 'accountNumber' | 'accountType' | 'accountStatus' | 'paymentStatus' | 'dateOpened' | 'balance'>): MatchRow {
  return {
    id: row.id,
    bureau: row.bureau,
    creditorName: billingIdentity(row.creditorName),
    originalCreditor: row.originalCreditor ? billingIdentity(row.originalCreditor) : null,
    accountNumber: billingOptionalIdentity(row.accountNumber),
    accountType: row.accountType,
    accountStatus: row.accountStatus,
    dateOpened: row.dateOpened,
    balance: row.balance,
    isNegative: isNegativeAccountRow(row),
  };
}

/**
 * Proof rows stay fail-closed: a null-bureau or unreadable row could be the very tradeline a
 * deletion claim depends on, so one unreadable creditor stops the whole report. The log names the report only.
 */
function proofMatchRows(reportId: string, accounts: Parameters<typeof toMatchRow>[0][]): MatchRow[] {
  try {
    return accounts.map(toMatchRow);
  } catch (error) {
    if (error instanceof BillingEvidenceError) {
      logServerEvent({ level: 'warn', event: 'deletion_detection.billing_evidence_unreadable', resourceType: 'credit_report', resourceId: reportId });
    }
    throw error;
  }
}

const ACCOUNT_COLUMNS = {
  id: creditAccounts.id,
  bureau: creditAccounts.bureau,
  creditorName: creditAccounts.creditorName,
  originalCreditor: creditAccounts.originalCreditor,
  accountNumber: creditAccounts.accountNumber,
  accountType: creditAccounts.accountType,
  accountStatus: creditAccounts.accountStatus,
  paymentStatus: creditAccounts.paymentStatus,
  dateOpened: creditAccounts.dateOpened,
  balance: creditAccounts.balance,
  tradelineKey: creditAccounts.tradelineKey,
};

/**
 * The stored items a dispute covers: the one it names, or, for a combined letter (which names none), every item of the
 * same client listed in its snapshot. Item ids are UUIDs and the snapshot is JSON the server wrote, so the text match is
 * exact, and unlike a JSON cast it cannot fail on an unreadable legacy snapshot.
 */
const coversItem = or(
  eq(disputes.negativeItemId, negativeItems.id),
  and(isNull(disputes.negativeItemId), sql`strpos(${disputes.letterContextSnapshot}, '"id":"' || ${negativeItems.id} || '"') > 0`),
);

/**
 * The bureaus a dispute can have removed an account from. A bureau dispute reaches its own bureau. A letter to a
 * creditor or collector stores no real bureau: the company can stop reporting to all of them, and the client is charged
 * for a removal whatever letter caused it (ADR 0006), so every bureau that reported the account is checked.
 */
function bureausReached(row: { bureau: string; escalationPath: string | null; disputeType: string | null; methodology: string | null }): readonly SpecificBureau[] {
  return isCompanyDispute(row) ? SPECIFIC : SPECIFIC.filter((bureau) => bureau === row.bureau);
}

const DISPUTE_STATUSES = ['sent', 'in_progress', 'responded', 'resolved', 'escalated'];

type LoadedCandidate = DetectionCandidate & { baselineVersion: string };

type BureauFlags = { itemBureau: string | null; onTransunion: boolean | null; onExperian: boolean | null; onEquifax: boolean | null };
type StoredItem = BureauFlags & { id: string; itemType: NegativeItemType; creditAccountId: string | null; source: string };

const flagOf = (item: BureauFlags, bureau: SpecificBureau) => Boolean({ transunion: item.onTransunion, experian: item.onExperian, equifax: item.onEquifax }[bureau]);

/** Whether the item was negative at this bureau. Items saved without any bureau flag count where their own account row is. */
function itemNegativeAt(item: StoredItem, bureau: SpecificBureau, accountId: string): boolean {
  if (item.onTransunion || item.onExperian || item.onEquifax) return flagOf(item, bureau);
  return canonicalBureau(item.itemBureau) === bureau || item.creditAccountId === accountId;
}

/**
 * One report's items, parsed ones first, in a fixed order. One account has several when its bureaus disagree on the type
 * or the dates.
 */
async function loadReportItems(reportId: string): Promise<StoredItem[]> {
  const items = await db
    .select({
      id: negativeItems.id, itemType: negativeItems.itemType, creditAccountId: negativeItems.creditAccountId, itemBureau: negativeItems.bureau, source: negativeItems.source,
      onTransunion: negativeItems.onTransunion, onExperian: negativeItems.onExperian, onEquifax: negativeItems.onEquifax,
    })
    .from(negativeItems)
    .where(eq(negativeItems.creditReportId, reportId))
    .orderBy(asc(negativeItems.id));
  return [...items].sort((a, b) => Number(a.source === 'manual') - Number(b.source === 'manual'));
}

type LoadInput = {
  engagementId: string;
  proofReportId?: string;
  disputeId?: string;
  /** Only this account or bureau: nothing else is read, so an unreadable account elsewhere in the letter cannot stop it. */
  only?: { negativeItemId?: string; bureau?: SpecificBureau };
  /** Report an unreadable account as skipped instead of refusing. For lists only: a charge decision always refuses. */
  skipUnreadable?: boolean;
};

/**
 * Every account and bureau each sent letter covers, one entry per letter, earliest sent first. The planner decides which
 * letter claims an account: a letter that cannot be billed must not hide a later one that can.
 */
async function loadCandidates(input: LoadInput): Promise<{ candidates: LoadedCandidate[]; skipped: DetectionSkip[] }> {
  const rows = await db
    .select({
      disputeId: disputes.id,
      round: disputes.round,
      bureau: disputes.bureau,
      escalationPath: disputes.escalationPath,
      disputeType: disputes.disputeType,
      methodology: disputes.methodology,
      negativeItemId: negativeItems.id,
      itemType: negativeItems.itemType,
      creditAccountId: negativeItems.creditAccountId,
      sentAt: disputes.sentAt,
      responseReceivedAt: disputes.responseReceivedAt,
      outcome: disputes.outcome,
      letterContextSnapshot: disputes.letterContextSnapshot,
      disputeAccountNumber: disputes.accountNumber,
      baselineReportId: negativeItems.creditReportId,
      baselineVersion: reportVersion,
      baselineReportDate: creditReports.reportDate,
      baselineReviewStatus: creditReports.parserReviewStatus,
      baselineRawData: creditReports.rawData,
      source: negativeItems.source,
      creditorName: negativeItems.creditorName,
      originalCreditor: negativeItems.originalCreditor,
      amount: negativeItems.amount,
      itemBureau: negativeItems.bureau,
      onTransunion: negativeItems.onTransunion,
      onExperian: negativeItems.onExperian,
      onEquifax: negativeItems.onEquifax,
    })
    .from(disputes)
    // Same client only: a dispute can never match another client's negative item.
    .innerJoin(negativeItems, and(coversItem, eq(negativeItems.clientId, disputes.clientId)))
    .innerJoin(creditReports, and(eq(creditReports.id, negativeItems.creditReportId), eq(creditReports.clientId, disputes.clientId)))
    .where(and(
      eq(disputes.serviceEngagementId, input.engagementId),
      ...(input.disputeId ? [eq(disputes.id, input.disputeId)] : []),
      inArray(disputes.status, DISPUTE_STATUSES),
    ))
    .orderBy(asc(disputes.sentAt), asc(disputes.round), asc(disputes.createdAt), asc(disputes.id), asc(negativeItems.id));

  // Raw rows only: a creditor is decoded lazily for the one baseline row a candidate uses, so an unreadable
  // unrelated row cannot block the engagement. A chosen baseline that is unreadable still fails closed.
  const accountsByReport = new Map<string, SelectedAccount[]>();
  const skipped: DetectionSkip[] = [];
  const candidates: LoadedCandidate[] = [];
  const itemsByReport = new Map<string, StoredItem[]>();
  /** One entry per letter, account and bureau: a letter can list two items of one account. */
  const listed = new Map<string, number>();
  /** Everything each letter covers, checked or not, so a "deleted" answer is trusted only when it can mean one thing. */
  const covered = new Map<string, Set<string>>();
  const snapshots = new Map<string, string | null>();

  for (const row of rows) {
    const cover = (key: string) => covered.set(row.disputeId, (covered.get(row.disputeId) ?? new Set()).add(key));
    snapshots.set(row.disputeId, row.letterContextSnapshot ?? null);
    const bureaus = bureausReached(row);
    if (bureaus.length === 0) continue;
    const toCompany = isCompanyDispute(row);
    const skippedBureau = toCompany ? null : bureaus[0];
    if (input.proofReportId && row.baselineReportId === input.proofReportId) continue;

    // A re-parse held for review must not be cited as a baseline (see lockBillingEvidence); the next run after approval picks it up.
    if (isHeldReparse({ parserReviewStatus: row.baselineReviewStatus, rawData: row.baselineRawData })) {
      logServerEvent({ level: 'warn', event: 'deletion_detection.baseline_report_under_review', resourceType: 'credit_report', resourceId: row.baselineReportId });
      skipped.push({ negativeItemId: row.negativeItemId, bureau: skippedBureau, reason: 'baseline_report_under_review' });
      cover(`unchecked|${row.negativeItemId}`);
      continue;
    }

    // A status alone never proves a dispute was sent: it must have a recorded send date. Checked after the held-baseline
    // test so that retry signal is kept, and reported on its own so staff are told what is missing. Never a candidate.
    // A letter to a company is checked per bureau below, so only the bureaus that reported the account are named.
    if (!row.sentAt && skippedBureau) {
      skipped.push({ negativeItemId: row.negativeItemId, bureau: skippedBureau, reason: 'missing_send_date' });
      continue;
    }

    if (!accountsByReport.has(row.baselineReportId)) {
      const accounts = await db.select(ACCOUNT_COLUMNS).from(creditAccounts).where(eq(creditAccounts.creditReportId, row.baselineReportId));
      accountsByReport.set(row.baselineReportId, accounts);
    }

    const accounts = accountsByReport.get(row.baselineReportId) ?? [];
    const linked = row.creditAccountId ? accounts.find((account) => account.id === row.creditAccountId) : undefined;
    const { ids: accountIds, unreadableBureaus } = linked ? tradelineRowIds(accounts, linked) : { ids: new Set<string>(), unreadableBureaus: new Set<string>() };
    let reached = false;
    for (const bureau of bureaus) {
      const parsedRaw = accounts.find((account) => canonicalBureau(account.bureau) === bureau && accountIds.has(account.id));
      // A manual item with no parsed row: its own values are the baseline (original values, never corrections).
      const manual = !parsedRaw && row.source === 'manual' && (!toCompany || manualItemReportedOn(row, bureau));
      // A row here may be this account, but the details that would show it cannot be read. "Not reported" would lose the
      // charge without a word, so it is refused or reported like any other unreadable evidence.
      if (!parsedRaw && !manual && unreadableBureaus.has(bureau)) {
        reached = true;
        cover(`unchecked|${row.negativeItemId}`);
        if (!row.sentAt) {
          skipped.push({ negativeItemId: row.negativeItemId, bureau, reason: 'missing_send_date' });
          continue;
        }
        if (input.only?.bureau && input.only.bureau !== bureau) continue;
        if (input.only?.negativeItemId && input.only.negativeItemId !== row.negativeItemId) continue;
        logServerEvent({ level: 'warn', event: 'deletion_detection.billing_evidence_unreadable', resourceType: 'credit_report', resourceId: row.baselineReportId });
        if (!input.skipUnreadable) throw new BillingEvidenceError('Unreadable billing identity.');
        skipped.push({ negativeItemId: row.negativeItemId, bureau, reason: 'billing_evidence_unreadable' });
        continue;
      }
      if (!parsedRaw && !manual) {
        // A bureau that never reported the account has nothing to remove: expected for a letter to a company.
        if (toCompany) continue;
        logServerEvent({ level: 'warn', event: 'deletion_detection.baseline_row_not_found', resourceType: 'dispute', resourceId: row.disputeId });
        skipped.push({ negativeItemId: row.negativeItemId, bureau, reason: 'baseline_row_not_found' });
        cover(`unchecked|${row.negativeItemId}`);
        continue;
      }
      reached = true;
      if (!row.sentAt) {
        skipped.push({ negativeItemId: row.negativeItemId, bureau, reason: 'missing_send_date' });
        continue;
      }

      // The item that was negative at this bureau sets the type, the price and the charge's item, whichever item of the
      // account the letter named, so every letter about the account agrees on them.
      let item: { id: string; itemType: NegativeItemType } = { id: row.negativeItemId, itemType: row.itemType };
      let siblingItemIds = [row.negativeItemId];
      let notNegativeAtBureau = false;
      let itemTypes: NegativeItemType[] | undefined;
      if (parsedRaw) {
        if (!itemsByReport.has(row.baselineReportId)) itemsByReport.set(row.baselineReportId, await loadReportItems(row.baselineReportId));
        const siblings = (itemsByReport.get(row.baselineReportId) ?? []).filter((entry) => entry.id === row.negativeItemId || (entry.creditAccountId && accountIds.has(entry.creditAccountId)));
        const negativeHere = siblings.filter((entry) => itemNegativeAt(entry, bureau, parsedRaw.id));
        item = negativeHere[0] ?? siblings[0] ?? item;
        const distinctTypes = [...new Set(negativeHere.map((entry) => entry.itemType))];
        if (distinctTypes.length > 1) itemTypes = distinctTypes;
        siblingItemIds = [...new Set([row.negativeItemId, ...siblings.map((entry) => entry.id)])];
        notNegativeAtBureau = negativeHere.length === 0;
      }
      cover(`${bureau}|${item.id}`);
      if (input.only?.bureau && input.only.bureau !== bureau) continue;
      if (input.only?.negativeItemId && input.only.negativeItemId !== item.id) continue;

      let baseline: MatchRow;
      try {
        // An unreadable account number stored on the dispute itself also stops billing rather than silently falling back.
        billingOptionalIdentity(row.disputeAccountNumber);
        baseline = parsedRaw ? toMatchRow(parsedRaw) : manualBaseline(row, bureau);
      } catch (error) {
        if (!(error instanceof BillingEvidenceError)) throw error;
        logServerEvent({ level: 'warn', event: 'deletion_detection.billing_evidence_unreadable',
          ...(parsedRaw ? { resourceType: 'credit_report', resourceId: row.baselineReportId } : { resourceType: 'negative_item', resourceId: row.negativeItemId }) });
        if (!input.skipUnreadable) throw error;
        skipped.push({ negativeItemId: item.id, bureau, reason: 'billing_evidence_unreadable' });
        continue;
      }

      const entry = `${row.disputeId}|${bureau}|${baseline.id}`;
      const joined = Boolean(parsedRaw && !linked?.tradelineKey && parsedRaw.id !== row.creditAccountId);
      const earlier = listed.get(entry);
      // The letter's own item for this row beats another of its items that only looks like it.
      if (earlier !== undefined && (joined || !candidates[earlier].joinedWithoutKey)) continue;
      const position = earlier ?? candidates.length;
      listed.set(entry, position);

      candidates[position] = {
        negativeItemId: item.id,
        disputeId: row.disputeId,
        disputeRound: row.round ?? 1,
        bureau,
        itemType: item.itemType,
        baselineReportId: row.baselineReportId,
        baseline,
        baselineReportDate: row.baselineReportDate,
        baselineVersion: row.baselineVersion,
        disputeSentAt: row.sentAt,
        disputeResponseReceivedAt: row.responseReceivedAt ?? null,
        siblingItemIds,
        ...(row.outcome === 'deleted' && row.responseReceivedAt ? { answeredDeleted: true } : {}),
        ...(manual ? { manual: true } : {}),
        ...(notNegativeAtBureau ? { notNegativeAtBureau: true } : {}),
        ...(itemTypes ? { itemTypes } : {}),
        ...(joined ? { joinedWithoutKey: true } : {}),
      };
    }
    if (toCompany && !reached) {
      logServerEvent({ level: 'warn', event: 'deletion_detection.baseline_row_not_found', resourceType: 'dispute', resourceId: row.disputeId });
      skipped.push({ negativeItemId: row.negativeItemId, bureau: null, reason: 'baseline_row_not_found' });
      cover(`unchecked|${row.negativeItemId}`);
    }
  }
  for (const candidate of candidates) {
    if ((covered.get(candidate.disputeId)?.size ?? 0) > 1 || listsOtherItems(snapshots.get(candidate.disputeId) ?? null, candidate)) delete candidate.answeredDeleted;
  }
  return { candidates, skipped: uniqueSkips(skipped) };
}

/** The month opened, as tradelineMatchKey compares it; null when it is missing, which never matches. */
const openedMonth = (account: SelectedAccount) => tradelineMatchKey({ ...account, tradelineKey: null, accountNumber: null, creditorName: '' });

/**
 * The rows of one account on its report, one per bureau. Some reports are saved without a grouping key; there the visible
 * digits and month opened (or the creditor and month) decide, unless other digits differ or two rows of one bureau fit.
 * That is only a likeness, so a charge for such a row always goes to staff (joinedWithoutKey).
 * `unreadableBureaus`: bureaus with an ungrouped row opened the same month that could not be compared because its details,
 * or the linked row's, cannot be read. A row of another month never matches, so it is not counted.
 */
function tradelineRowIds(accounts: SelectedAccount[], linked: SelectedAccount): { ids: Set<string>; unreadableBureaus: Set<string> } {
  if (linked.tradelineKey) {
    return {
      ids: new Set(accounts.filter((account) => account.id === linked.id || account.tradelineKey === linked.tradelineKey).map((account) => account.id)),
      unreadableBureaus: new Set(),
    };
  }
  const decode = (account: SelectedAccount) => {
    if (account.tradelineKey) return null;
    try {
      const accountNumber = billingOptionalIdentity(account.accountNumber);
      const byNumber = (accountNumber ?? '').replace(/\D/g, '').length >= 4;
      const key = tradelineMatchKey({ ...account, accountNumber, creditorName: byNumber ? '' : billingIdentity(account.creditorName) });
      return key ? { key, accountNumber } : null;
    } catch (error) {
      if (error instanceof BillingEvidenceError) return 'unreadable' as const;
      throw error;
    }
  };
  const linkedDecoded = decode(linked);
  const alike = linkedDecoded && linkedDecoded !== 'unreadable' ? accounts.filter((account) => {
    if (!canonicalBureau(account.bureau)) return false;
    const candidate = decode(account);
    return candidate !== null && candidate !== 'unreadable' && candidate.key === linkedDecoded.key
      && compareMaskedDigits(linkedDecoded.accountNumber, candidate.accountNumber) !== 'disagree';
  }) : [];
  const oneEach = new Set(alike.map((account) => canonicalBureau(account.bureau))).size === alike.length;
  const opened = openedMonth(linked);
  const unreadableBureaus = new Set(accounts.flatMap((account) => {
    const bureau = canonicalBureau(account.bureau);
    if (!bureau || account.id === linked.id || account.tradelineKey || !opened || openedMonth(account) !== opened) return [];
    return linkedDecoded === 'unreadable' || decode(account) === 'unreadable' ? [bureau] : [];
  }));
  // An unreadable row at a bureau that already has a like one (or the linked one) may be a second, which would drop every
  // likeness. Which row is the account is then not known, so the bureaus joined only by likeness are uncertain too.
  const joined = oneEach ? alike.filter((account) => account.id !== linked.id) : [];
  if ([linked, ...joined].some((account) => unreadableBureaus.has(canonicalBureau(account.bureau) ?? ''))) {
    return { ids: new Set([linked.id]), unreadableBureaus: new Set([...unreadableBureaus, ...joined.flatMap((account) => canonicalBureau(account.bureau) ?? [])]) };
  }
  return { ids: new Set([linked.id, ...joined.map((account) => account.id)]), unreadableBureaus };
}

/** Whether the letter listed anything besides this account, an inquiry included. Items stored for one account count once. */
function listsOtherItems(snapshot: string | null, candidate: DetectionCandidate): boolean {
  const sameAccount = new Set([candidate.negativeItemId, ...(candidate.siblingItemIds ?? [])]);
  return new Set(snapshotItemIds(snapshot).map((id) => (sameAccount.has(id) ? candidate.negativeItemId : id))).size > 1;
}

/** The bureaus staff recorded for an item they added by hand. */
function manualItemReportedOn(item: BureauFlags, bureau: SpecificBureau): boolean {
  return canonicalBureau(item.itemBureau) === bureau || flagOf(item, bureau);
}

function manualBaseline(
  item: { negativeItemId: string; creditorName: string; originalCreditor: string | null; amount: number | null },
  bureau: SpecificBureau,
): MatchRow {
  return {
    id: item.negativeItemId,
    bureau,
    creditorName: billingIdentity(item.creditorName),
    originalCreditor: item.originalCreditor ? billingIdentity(item.originalCreditor) : null,
    accountNumber: null,
    accountType: null,
    accountStatus: null,
    dateOpened: null,
    balance: item.amount,
    isNegative: true,
  };
}

/**
 * Live corrections to each candidate's baseline row, keyed by baseline id, for match_signals
 * evidence only. A manual item's baseline id is the item id, so its own corrections apply.
 */
export async function loadBaselineCorrections(candidates: DetectionCandidate[]): Promise<Record<string, CorrectionRecord[]>> {
  if (candidates.length === 0) return {};
  const byTarget = await loadLiveCorrections(candidates.map((candidate) => ({
    kind: candidate.manual ? 'negative_item' as const : 'credit_account' as const,
    id: candidate.baseline.id,
  })));
  const result: Record<string, CorrectionRecord[]> = {};
  for (const candidate of candidates) {
    const records = byTarget.get(`${candidate.manual ? 'negative_item' : 'credit_account'}:${candidate.baseline.id}`);
    if (records && records.length > 0) result[candidate.baseline.id] = records;
  }
  return result;
}

/**
 * Every account and bureau one dispute covers inside one engagement; empty when it is not a checkable disputed
 * tradeline. A combined letter covers several accounts and a letter to a company can cover several bureaus.
 */
export async function loadDisputeCandidates(disputeId: string, engagementId: string, only?: LoadInput['only']): Promise<LoadedCandidate[]> {
  return (await loadCandidates({ engagementId, disputeId, only })).candidates;
}

/** Every account and bureau each letter in the engagement covers, with what could not be checked and why. For lists. */
export async function loadEngagementCandidates(engagementId: string): Promise<{ candidates: LoadedCandidate[]; skipped: DetectionSkip[] }> {
  const { candidates, skipped } = await loadCandidates({ engagementId, skipUnreadable: true });
  // An account another letter covers at the same bureau is listed after all.
  return { candidates, skipped: withoutAnswered(skipped, candidates) };
}

/**
 * The newest approved report that covers the bureau, with that bureau's parsed rows.
 * Reads original parsed values only.
 */
export async function loadNewestCoveringReport(
  clientId: string,
  bureau: SpecificBureau,
): Promise<{ id: string; version: string; bureau: string | null; reportDate: Date; rows: MatchRow[] } | null> {
  const reports = await db
    .select({ id: creditReports.id, version: reportVersion, bureau: creditReports.bureau, reportDate: creditReports.reportDate })
    .from(creditReports)
    .where(and(eq(creditReports.clientId, clientId), eq(creditReports.parseStatus, 'completed'), eq(creditReports.parserReviewStatus, 'approved'), isNotNull(creditReports.reportDate)))
    .orderBy(desc(creditReports.reportDate));
  for (const report of reports) {
    if (!report.reportDate) continue;
    // Scope first: an unrelated-bureau report must not be decoded (one unreadable row would block this bureau).
    if (!reportCoversBureau(report.bureau, bureau, [{ bureau }])) continue;
    const accounts = await db.select(ACCOUNT_COLUMNS).from(creditAccounts).where(eq(creditAccounts.creditReportId, report.id));
    const rows = proofMatchRows(report.id, accounts);
    if (covers(report.bureau, bureau, rows)) return { ...report, reportDate: report.reportDate, rows };
  }
  return null;
}

/** A report's parsed account rows as match rows (original parsed values only). */
export async function loadReportMatchRows(reportId: string): Promise<MatchRow[]> {
  const accounts = await db.select(ACCOUNT_COLUMNS).from(creditAccounts).where(eq(creditAccounts.creditReportId, reportId));
  return proofMatchRows(reportId, accounts);
}

/** True when a dispute is not checkable only because its baseline report is a held re-parse awaiting review. */
export async function baselineUnderReview(disputeId: string, engagementId: string): Promise<boolean> {
  const { skipped } = await loadCandidates({ engagementId, disputeId });
  return skipped.some((skip) => skip.reason === 'baseline_report_under_review');
}

/** True when a dispute is not checkable only because it has a sent status but no recorded send date. */
export async function disputeMissingSendDate(disputeId: string, engagementId: string): Promise<boolean> {
  const { skipped } = await loadCandidates({ engagementId, disputeId });
  return skipped.some((skip) => skip.reason === 'missing_send_date');
}

/**
 * The parsed row a charge was detected from: the negative item's account on the baseline report for
 * the charge's bureau, or the same tradeline on that report (as loadCandidates resolves it).
 */
export async function loadBaselineRow(input: { baselineReportId: string; negativeItemId: string; bureau: SpecificBureau }): Promise<MatchRow | null> {
  const [item] = await db
    .select({
      creditAccountId: negativeItems.creditAccountId,
      source: negativeItems.source,
      creditorName: negativeItems.creditorName,
      originalCreditor: negativeItems.originalCreditor,
      amount: negativeItems.amount,
    })
    .from(negativeItems)
    .where(eq(negativeItems.id, input.negativeItemId))
    .limit(1);
  if (!item) return null;
  if (!item.creditAccountId) {
    // A manual item with no parsed account: its own original values are the baseline, as at detection.
    if (item.source !== 'manual') return null;
    return manualBaseline({ negativeItemId: input.negativeItemId, ...item }, input.bureau);
  }
  const accounts = await db.select(ACCOUNT_COLUMNS).from(creditAccounts).where(eq(creditAccounts.creditReportId, input.baselineReportId));
  const linked = accounts.find((account) => account.id === item.creditAccountId);
  const rows = linked ? tradelineRowIds(accounts, linked) : null;
  const baseline = accounts.find((account) => canonicalBureau(account.bureau) === input.bureau && rows?.ids.has(account.id));
  // Unreadable is not the same as absent: the caller must not go on as if this bureau never had the account.
  if (!baseline && rows?.unreadableBureaus.has(input.bureau)) throw new BillingEvidenceError('Unreadable billing identity.');
  return baseline ? toMatchRow(baseline) : null;
}

/** Bureaus covered by a later approved report for the client; an older report must not decide those. */
async function loadSupersededBureaus(clientId: string, proof: { id: string; reportDate: Date | null }): Promise<Set<string>> {
  if (!proof.reportDate) return new Set();
  const later = await db
    .select({ id: creditReports.id, reportDate: creditReports.reportDate })
    .from(creditReports)
    .where(and(eq(creditReports.clientId, clientId), eq(creditReports.parseStatus, 'completed'), eq(creditReports.parserReviewStatus, 'approved')));
  const laterIds = later.filter((row) => row.id !== proof.id && row.reportDate && row.reportDate.getTime() > proof.reportDate!.getTime()).map((row) => row.id);
  if (laterIds.length === 0) return new Set();
  const rows = await db.select({ bureau: creditAccounts.bureau }).from(creditAccounts).where(inArray(creditAccounts.creditReportId, laterIds));
  return new Set(rows.map((row) => canonicalBureau(row.bureau)).filter((value): value is string => Boolean(value)));
}

/** A report must still be completed and approved at the moment charges are written. */
export function proofReportAllowsConfirmation(report: { parseStatus: string | null; parserReviewStatus: string | null } | null | undefined): boolean {
  return report?.parseStatus === 'completed' && report.parserReviewStatus === 'approved';
}

type ReadTx = Pick<typeof db, 'select'>;

/** For confirm paths: refuses a report-proven charge whose proof report is no longer approved. */
export async function assertProofReportApproved(
  tx: ReadTx,
  chargeId: string,
): Promise<{ ok: true } | { ok: false; reason: 'charge_not_found' | 'proof_report_not_approved' | 'proof_required' }> {
  const [charge] = await tx
    .select({ proofKind: deletionCharges.proofKind, proofReportId: deletionCharges.proofReportId, proofDocumentUrl: deletionCharges.proofDocumentUrl })
    .from(deletionCharges)
    .where(eq(deletionCharges.id, chargeId))
    .limit(1);
  if (!charge) return { ok: false, reason: 'charge_not_found' };
  // A bureau-letter charge is only as good as the letter on file. Backfilled charges start without one.
  if (charge.proofKind !== 'report_absence') return charge.proofDocumentUrl ? { ok: true } : { ok: false, reason: 'proof_required' };
  if (!charge.proofReportId) return { ok: false, reason: 'proof_report_not_approved' };
  const [report] = await tx
    .select({ parseStatus: creditReports.parseStatus, parserReviewStatus: creditReports.parserReviewStatus })
    .from(creditReports)
    .where(eq(creditReports.id, charge.proofReportId))
    .limit(1);
  return proofReportAllowsConfirmation(report) ? { ok: true } : { ok: false, reason: 'proof_report_not_approved' };
}

/**
 * Writes the planned charges. The proof report row is locked and re-checked first so a concurrent
 * reject cannot slip between planning and writing; if approval was withdrawn nothing is inserted.
 */
export async function persistDetectionPlan(input: {
  claimedAt?: Date;
  proofVersion: string;
  clientId: string;
  engagementId: string;
  proofReportId: string;
  plan: DetectionPlan;
  now: Date;
}): Promise<{ created: number; plan: DetectionPlan }> {
  if (input.plan.charges.length === 0) return { created: 0, plan: input.plan };
  return db.transaction(async (tx) => {
    const reports = await lockBillingEvidence(tx, input.clientId, [
      { id: input.proofReportId, version: input.proofVersion },
      ...input.plan.charges.map(charge => ({ id: charge.baselineReportId, version: charge.baselineVersion })),
    ]);
    const locked = reports.get(input.proofReportId);
    if (!proofReportAllowsConfirmation(locked) || (input.claimedAt && locked?.parseStartedAt?.getTime() !== input.claimedAt.getTime())) {
      return {
        created: 0,
        plan: {
          charges: [],
          skipped: [
            ...input.plan.skipped,
            ...input.plan.charges.map((charge) => ({ negativeItemId: charge.negativeItemId, bureau: charge.bureau, reason: 'proof_report_not_approved' as const })),
          ],
        },
      };
    }
    // The engagement is read after the detection awaits, so a client cancellation may have committed since. Lock the
    // row shared (as billing does: lockEngagementBillingFacts) so a cancellation, which takes it FOR NO KEY UPDATE
    // after the agreement row, either committed before this read (and is seen) or waits until these charges are
    // written. Lock order here is report, then engagement; the cancel path never locks a report, so no cycle forms.
    const [engagement] = await tx
      .select({ closureReason: serviceEngagements.closureReason })
      .from(serviceEngagements)
      .where(eq(serviceEngagements.id, input.engagementId))
      .limit(1)
      .for('share');
    if (!engagement || engagement.closureReason === CLIENT_CANCELLATION_CLOSURE_REASON) {
      return {
        created: 0,
        plan: {
          charges: [],
          skipped: [
            ...input.plan.skipped,
            ...input.plan.charges.map((charge) => ({ negativeItemId: charge.negativeItemId, bureau: charge.bureau, reason: 'engagement_cancelled' as const })),
          ],
        },
      };
    }
    let inserted = 0;
    for (const charge of input.plan.charges) {
      const id = randomUUID();
      const rows = await tx
        .insert(deletionCharges)
        .values({
          id,
          clientId: input.clientId,
          serviceEngagementId: input.engagementId,
          negativeItemId: charge.negativeItemId,
          bureau: charge.bureau,
          tradelineIdentity: charge.tradelineIdentity,
          disputeId: charge.disputeId,
          disputeRound: charge.disputeRound,
          itemType: charge.itemType,
          creditorName: encryptChargeCreditor(charge.baseline.creditorName),
          accountNumberMasked: maskAccountNumber(charge.baseline.accountNumber),
          amountCents: charge.amountCents,
          status: charge.status,
          proofKind: 'report_absence',
          baselineReportId: charge.baselineReportId,
          proofReportId: input.proofReportId,
          matchConfidence: Math.round(charge.matchConfidence),
          matchSignals: encryptMatchSignals(charge.matchSignals),
          detectedAt: input.now,
          createdAt: input.now,
          updatedAt: input.now,
        })
        .onConflictDoNothing()
        .returning({ id: deletionCharges.id });
      if (rows.length === 0) continue;
      inserted += 1;
      await tx.insert(paymentAuditLog).values({
        id: randomUUID(),
        clientId: input.clientId,
        action: 'deletion_charge_detected',
        details: JSON.stringify({
          deletion_charge_id: id,
          tradeline_identity: charge.tradelineIdentity,
          status: charge.status,
          amount_cents: charge.amountCents,
        }),
        createdAt: input.now,
      });
    }
    return { created: inserted, plan: input.plan };
  });
}

/**
 * Tradelines live detection must not create a charge for: every existing charge, rejected ones
 * included (staff rejected them), except a charge rejected as reinserted, which may be detected
 * again only by a proof report dated after that rejection.
 */
export function blockingIdentities(
  rows: ExistingCharge[],
  proofReportDate: Date | null,
): Set<string> {
  return new Set(rows
    .filter((row) => !(rejectedBefore(row, proofReportDate) && readOptionalText(row.rejectionReason).value === 'reinserted'))
    .map((row) => row.identity));
}

/**
 * Blocked identities that a readable reason might have released: every charge blocking them was rejected before the
 * proof report, and at least one saved reason cannot be read. They stay blocked, and billing stays pending for them.
 */
export function unreadableRejections(rows: ExistingCharge[], proofReportDate: Date | null): Set<string> {
  const unreadable = rows.filter((row) => rejectedBefore(row, proofReportDate) && readOptionalText(row.rejectionReason).unreadable);
  const settled = blockingIdentities(rows.filter((row) => !unreadable.includes(row)), proofReportDate);
  return new Set(unreadable.map((row) => row.identity).filter((identity) => !settled.has(identity)));
}

type ExistingCharge = { identity: string; status: string; rejectionReason: string | null; updatedAt: Date | null };

const rejectedBefore = (row: ExistingCharge, proofReportDate: Date | null) => row.status === 'rejected'
  && row.updatedAt !== null
  && proofReportDate !== null
  && proofReportDate.getTime() > row.updatedAt.getTime();

export type RunDeletionDetectionResult =
  | { result: 'ran'; created: number; plan: DetectionPlan }
  | { result: 'skipped'; reason: 'not_pay_per_delete' | 'engagement_not_found' | 'report_not_found' };

/**
 * Deletion charges exist only for a Credit Restoration engagement: every one is pay-per-delete (ADR 0010).
 * Pass clientId to also require that the engagement belongs to that client.
 */
export async function assertPayPerDeleteEngagement(
  engagementId: string,
  clientId?: string,
): Promise<{ ok: true; clientId: string } | { ok: false; reason: 'engagement_not_found' | 'not_pay_per_delete' }> {
  const [engagement] = await db
    .select({ id: serviceEngagements.id, clientId: serviceEngagements.clientId, serviceType: serviceEngagements.serviceType })
    .from(serviceEngagements)
    .where(eq(serviceEngagements.id, engagementId))
    .limit(1);
  if (!engagement || (clientId !== undefined && engagement.clientId !== clientId)) return { ok: false, reason: 'engagement_not_found' };
  if (engagement.serviceType !== 'credit_restoration') {
    return { ok: false, reason: 'not_pay_per_delete' };
  }
  return { ok: true, clientId: engagement.clientId };
}

export async function runDeletionDetection(input: { engagementId: string; proofReportId: string; now: Date; claimedAt?: Date }): Promise<RunDeletionDetectionResult> {
  const eligible = await assertPayPerDeleteEngagement(input.engagementId);
  if (!eligible.ok) return { result: 'skipped', reason: eligible.reason };
  const engagement = { clientId: eligible.clientId };

  const [report] = await db
    .select({
      id: creditReports.id,
      version: reportVersion,
      clientId: creditReports.clientId,
      bureau: creditReports.bureau,
      parseStatus: creditReports.parseStatus,
      parserReviewStatus: creditReports.parserReviewStatus,
      reportDate: creditReports.reportDate,
    })
    .from(creditReports)
    .where(eq(creditReports.id, input.proofReportId))
    .limit(1);
  if (!report || report.clientId !== engagement.clientId) return { result: 'skipped', reason: 'report_not_found' };

  const { candidates, skipped: loaderSkipped } = await loadCandidates({ engagementId: input.engagementId, proofReportId: input.proofReportId });
  const corrections = await loadBaselineCorrections(candidates);
  const supersededBureaus = await loadSupersededBureaus(engagement.clientId, report);
  const proofAccounts = await db.select(ACCOUNT_COLUMNS).from(creditAccounts).where(eq(creditAccounts.creditReportId, input.proofReportId));
  const existing = await db
    .select({
      identity: deletionCharges.tradelineIdentity,
      status: deletionCharges.status,
      rejectionReason: deletionCharges.rejectionReason,
      updatedAt: deletionCharges.updatedAt,
    })
    .from(deletionCharges)
    .where(eq(deletionCharges.serviceEngagementId, input.engagementId));
  const legacy = await loadLegacyInvoices(input.engagementId);
  const termsLockedAt = await loadTermsLockedAt(input.engagementId);

  const plan = planDetection({
    proofReport: { id: report.id, bureau: report.bureau, parseStatus: report.parseStatus, parserReviewStatus: report.parserReviewStatus, reportDate: report.reportDate },
    proofRows: proofMatchRows(report.id, proofAccounts),
    candidates,
    existingIdentities: blockingIdentities(existing, report.reportDate),
    unreadableIdentities: unreadableRejections(existing, report.reportDate),
    prices: await loadLockedPrices(input.engagementId),
    supersededBureaus,
    guards: { legacyCutoff: legacy.cutoff, termsLockedAt },
    corrections,
  });
  // Only a charge answers a letter that could not be checked: when nothing was billed, staff still need to hear about it.
  const blocked = blockingIdentities(existing, report.reportDate);
  plan.skipped.push(...withoutAnswered(loaderSkipped, [...plan.charges, ...candidates.filter((entry) => candidateIdentity(entry).isIn(blocked))]));

  const persisted = await persistDetectionPlan({ ...input, clientId: engagement.clientId, proofVersion: report.version, plan });
  return { result: 'ran', created: persisted.created, plan: persisted.plan };
}


export type BackfillSkipReason = SkipReason | 'covered_by_legacy_invoice' | 'no_response_date' | 'not_a_checkable_item' | 'fee_terms_not_locked' | 'several_items_without_report' | 'removed_by_earlier_letter';
export type BackfillSkip = { disputeId: string; reason: BackfillSkipReason };

/** A charge created from a past deletion: always needs_review, with or without a proof report. */
export type BackfillCharge = PlannedCharge & { proofReportId: string | null; proofVersion?: string };

function backfillSignals(raw: string, extra: Record<string, unknown> = {}): string {
  let parsed: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  const prior = typeof parsed.reviewReason === 'string' ? { priorReviewReason: parsed.reviewReason } : {};
  return JSON.stringify({ ...parsed, ...prior, reviewReason: 'backfill' satisfies ReviewReason, source: 'backfill', ...extra });
}

/**
 * planDetection with every planned charge forced to needs_review: a past deletion is never billed
 * on the automatic path, so staff must verify each one.
 */
export function planBackfill(facts: DetectionFacts): DetectionPlan {
  const plan = planDetection(facts);
  return {
    skipped: plan.skipped,
    charges: plan.charges.map((charge) => ({ ...charge, status: 'needs_review' as const, matchSignals: backfillSignals(charge.matchSignals) })),
  };
}

/**
 * A recorded deletion with no later approved report to confirm it. The charge carries no proof report
 * and no document, so it cannot be verified (see assertProofReportApproved) until staff rejects it
 * and records a bureau letter.
 */
export function planBackfillWithoutReport(input: { candidate: DetectionCandidate; prices: FeePrices | null; existingIdentities: Set<string>; corrections?: CorrectionRecord[] }):
  | { charge: BackfillCharge }
  | { skip: BackfillSkipReason } {
  if (!input.prices) return { skip: 'fee_terms_not_locked' };
  const amountCents = deletionPriceFor(input.prices, input.candidate.itemType);
  if (!Number.isInteger(amountCents) || amountCents <= 0) return { skip: 'fee_terms_not_locked' };
  const typeChoices = buildTypeChoices(input.candidate.itemTypes, input.prices);
  if (typeChoices === 'invalid_price') return { skip: 'fee_terms_not_locked' };
  const { identity, isIn } = candidateIdentity(input.candidate);
  if (isIn(input.existingIdentities)) return { skip: 'already_charged' };
  const priorReviewReason: ReviewReason | null = input.candidate.joinedWithoutKey ? 'joined_without_key'
    : input.candidate.manual ? 'manual_item'
      : input.candidate.notNegativeAtBureau ? 'not_negative_at_bureau'
        : typeChoices ? 'item_types_disagree' : null;
  return {
    charge: {
      ...input.candidate,
      tradelineIdentity: identity,
      status: 'needs_review',
      amountCents,
      matchConfidence: 0,
      proofReportId: null,
      matchSignals: JSON.stringify({
        reason: 'backfill_without_report',
        reviewReason: 'backfill_without_report' satisfies ReviewReason,
        source: 'backfill',
        ...(typeChoices ? { typeChoices } : {}),
        accountNumberCompared: input.candidate.baseline.accountNumber,
        ...(priorReviewReason ? { priorReviewReason } : {}),
        ...correctionsEntry(input.corrections),
      }),
    },
  };
}

/**
 * Writes backfilled charges. Every proof report they cite is locked (in id order) and re-checked
 * first, so a concurrent reject cannot slip in; charges citing a withdrawn report are skipped.
 * Each created charge gets an audit row with the actor and IP in the same transaction.
 */
export async function persistBackfillCharges(input: {
  clientId: string;
  engagementId: string;
  charges: BackfillCharge[];
  actorUserId: string;
  ipAddress: string | null;
  now: Date;
}): Promise<{ created: number; skipped: BackfillSkip[] }> {
  if (input.charges.length === 0) return { created: 0, skipped: [] };
  return db.transaction(async (tx) => {
    const reports = await lockBillingEvidence(tx, input.clientId, input.charges.flatMap(charge => [
      { id: charge.baselineReportId, version: charge.baselineVersion },
      ...(charge.proofReportId ? [{ id: charge.proofReportId, version: charge.proofVersion }] : []),
    ]));
    const skipped: BackfillSkip[] = [];
    let created = 0;
    for (const charge of input.charges) {
      if (charge.proofReportId && !proofReportAllowsConfirmation(reports.get(charge.proofReportId))) {
        skipped.push({ disputeId: charge.disputeId, reason: 'proof_report_not_approved' });
        continue;
      }
      const id = randomUUID();
      const rows = await tx
        .insert(deletionCharges)
        .values({
          id,
          clientId: input.clientId,
          serviceEngagementId: input.engagementId,
          negativeItemId: charge.negativeItemId,
          bureau: charge.bureau,
          tradelineIdentity: charge.tradelineIdentity,
          disputeId: charge.disputeId,
          disputeRound: charge.disputeRound,
          itemType: charge.itemType,
          creditorName: encryptChargeCreditor(charge.baseline.creditorName),
          accountNumberMasked: maskAccountNumber(charge.baseline.accountNumber),
          amountCents: charge.amountCents,
          status: 'needs_review',
          proofKind: charge.proofReportId ? 'report_absence' : 'bureau_letter',
          baselineReportId: charge.baselineReportId,
          proofReportId: charge.proofReportId,
          matchConfidence: charge.proofReportId ? Math.round(charge.matchConfidence) : null,
          matchSignals: encryptMatchSignals(charge.matchSignals),
          detectedAt: input.now,
          createdAt: input.now,
          updatedAt: input.now,
        })
        .onConflictDoNothing()
        .returning({ id: deletionCharges.id });
      if (rows.length === 0) {
        skipped.push({ disputeId: charge.disputeId, reason: 'already_charged' });
        continue;
      }
      created += 1;
      await tx.insert(paymentAuditLog).values({
        id: randomUUID(),
        clientId: input.clientId,
        action: 'deletion_charge_detected',
        details: JSON.stringify({
          deletion_charge_id: id,
          tradeline_identity: charge.tradelineIdentity,
          status: 'needs_review',
          amount_cents: charge.amountCents,
          source: 'backfill',
          proof_kind: charge.proofReportId ? 'report_absence' : 'bureau_letter',
        }),
        performedById: input.actorUserId,
        ipAddress: input.ipAddress,
        createdAt: input.now,
      });
    }
    return { created, skipped };
  });
}

function withLegacyNumbers(raw: string, numbers: string[]): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return JSON.stringify({ ...parsed, legacyInvoiceNumbers: numbers });
  } catch {
    // fall through
  }
  return JSON.stringify({ legacyInvoiceNumbers: numbers });
}

/**
 * Non-void legacy invoices (a legacy line, or no dispute round): the latest one dates what the flat fee already billed.
 * Late-removals invoices carry a negative `disputeRound` (non-null) with deletion lines, so they are never legacy.
 */
async function loadLegacyInvoices(engagementId: string): Promise<{ cutoff: Date | null; numbers: string[] }> {
  const rows = await db
    .select({ id: invoices.id, invoiceNumber: invoices.invoiceNumber, disputeRound: invoices.disputeRound, issuedAt: invoices.issuedAt, createdAt: invoices.createdAt })
    .from(invoices)
    .where(and(eq(invoices.serviceEngagementId, engagementId), ne(invoices.status, 'void')));
  if (rows.length === 0) return { cutoff: null, numbers: [] };
  const roundIds = rows.filter((row) => row.disputeRound !== null).map((row) => row.id);
  const lines = roundIds.length === 0
    ? []
    : await db
      .select({ invoiceId: invoiceLineItems.invoiceId })
      .from(invoiceLineItems)
      .where(and(inArray(invoiceLineItems.invoiceId, roundIds), eq(invoiceLineItems.kind, 'legacy')));
  const withLegacyLine = new Set(lines.map((line) => line.invoiceId));
  const legacy = rows.filter((row) => row.disputeRound === null || withLegacyLine.has(row.id));
  let cutoff: Date | null = null;
  for (const row of legacy) {
    const at = row.issuedAt ?? row.createdAt;
    if (at && (!cutoff || at.getTime() > cutoff.getTime())) cutoff = at;
  }
  return { cutoff, numbers: legacy.map((row) => row.invoiceNumber).sort() };
}

async function loadTermsLockedAt(engagementId: string): Promise<Date | null> {
  const [terms] = await db
    .select({ lockedAt: clientFeeTerms.lockedAt })
    .from(clientFeeTerms)
    .where(and(eq(clientFeeTerms.serviceEngagementId, engagementId), eq(clientFeeTerms.status, 'locked')))
    .limit(1);
  return terms?.lockedAt ?? null;
}

export async function loadBillingGuards(engagementId: string): Promise<LiveBillingGuards> {
  const termsLockedAt = await loadTermsLockedAt(engagementId);
  const legacy = await loadLegacyInvoices(engagementId);
  return { legacyCutoff: legacy.cutoff, termsLockedAt };
}

export type RunBackfillResult =
  | { result: 'ran'; created: number; skipped: BackfillSkip[] }
  | { result: 'skipped'; reason: 'not_pay_per_delete' | 'engagement_not_found' };

/**
 * Staff-triggered review of disputes already recorded as deleted. Same safety rules as live detection
 * (approved proof report covering the bureau, dated after the dispute and its baseline, locked prices),
 * except every charge is created needs_review. A dispute with no later approved report becomes a
 * needs_review charge with no proof, which staff must resolve with a bureau letter.
 */
export async function runBackfillDetection(input: {
  engagementId: string;
  clientId?: string;
  actorUserId: string;
  ipAddress: string | null;
  now: Date;
}): Promise<RunBackfillResult> {
  const eligible = await assertPayPerDeleteEngagement(input.engagementId, input.clientId);
  if (!eligible.ok) return { result: 'skipped', reason: eligible.reason };
  const clientId = eligible.clientId;

  const deletedRows = await db
    .select({ id: disputes.id, round: disputes.round, sentAt: disputes.sentAt, responseReceivedAt: disputes.responseReceivedAt, letterContextSnapshot: disputes.letterContextSnapshot })
    .from(disputes)
    .where(and(eq(disputes.serviceEngagementId, input.engagementId), eq(disputes.outcome, 'deleted')))
    .orderBy(asc(disputes.round), asc(disputes.createdAt));

  const prices = await loadLockedPrices(input.engagementId);
  // Every charge counts, rejected included: backfill must never resurrect a charge staff rejected.
  // Staff re-add a rejected item through a bureau letter upload.
  const existing = await db
    .select({ identity: deletionCharges.tradelineIdentity })
    .from(deletionCharges)
    .where(eq(deletionCharges.serviceEngagementId, input.engagementId));
  const seen = new Set(existing.map((row) => row.identity));
  const termsLockedAt = await loadTermsLockedAt(input.engagementId);
  const legacy = await loadLegacyInvoices(input.engagementId);
  // The first letter to reach an account claims its charge, so take them in the order that decides who earns it.
  const guards = { legacyCutoff: legacy.cutoff, termsLockedAt };
  const deleted = [...deletedRows].sort((a, b) => compareLetters(a, b, guards));
  // Only a second deleted dispute can have been sent after an earlier one's removal.
  const all = deleted.length > 1 ? (await loadCandidates({ engagementId: input.engagementId, skipUnreadable: true })).candidates : [];

  const skipped: BackfillSkip[] = [];
  const charges: BackfillCharge[] = [];
  const reports = new Map<SpecificBureau, Awaited<ReturnType<typeof loadNewestCoveringReport>>>();
  const superseded = new Map<string, Set<string>>();
  /** Rows matched only by likeness, taken last so a letter that names the account claims it first. */
  const byLikeness: Array<() => Promise<void>> = [];

  for (const dispute of deleted) {
    const skip = (reason: BackfillSkipReason) => skipped.push({ disputeId: dispute.id, reason });
    if (!dispute.responseReceivedAt) { skip('no_response_date'); continue; }
    // Answered before the latest legacy invoice: already billed under the flat-fee model.
    if (legacy.cutoff && dispute.responseReceivedAt.getTime() <= legacy.cutoff.getTime()) { skip('covered_by_legacy_invoice'); continue; }
    const { candidates, skipped: unchecked } = await loadCandidates({ engagementId: input.engagementId, disputeId: dispute.id });
    if (candidates.length === 0) {
      skip((['baseline_report_under_review', 'missing_send_date'] as const).find((reason) => unchecked.some((item) => item.reason === reason)) ?? 'not_a_checkable_item');
      continue;
    }
    for (const item of unchecked) skip(item.reason);
    const corrections = await loadBaselineCorrections(candidates);
    const respondedAt = dispute.responseReceivedAt;
    const claim = async (candidate: LoadedCandidate) => {
      if (sentAfterRemoval(candidate, all, guards)) { skip('removed_by_earlier_letter'); return; }
      if (!reports.has(candidate.bureau)) reports.set(candidate.bureau, await loadNewestCoveringReport(clientId, candidate.bureau));
      const report = reports.get(candidate.bureau) ?? null;

      // Only a report pulled after the bureau responded can confirm the deletion.
      if (!report || report.reportDate.getTime() <= respondedAt.getTime()) {
        // One "deleted" answer on a letter covering several accounts or bureaus does not say which were removed.
        // Everything the letter listed counts, an inquiry or an account that could not be checked included: any may be what was removed.
        if (candidates.length + unchecked.length > 1 || listsOtherItems(dispute.letterContextSnapshot, candidate)) { skip('several_items_without_report'); return; }
        const planned = planBackfillWithoutReport({ candidate, prices, existingIdentities: seen, corrections: corrections[candidate.baseline.id] });
        if ('skip' in planned) { skip(planned.skip); return; }
        charges.push(planned.charge);
        seen.add(planned.charge.tradelineIdentity);
        return;
      }

      if (!superseded.has(report.id)) superseded.set(report.id, await loadSupersededBureaus(clientId, { id: report.id, reportDate: report.reportDate }));
      const plan = planBackfill({
        proofReport: { id: report.id, bureau: report.bureau, parseStatus: 'completed', parserReviewStatus: 'approved', reportDate: report.reportDate },
        proofRows: report.rows,
        candidates: [candidate],
        existingIdentities: seen,
        prices,
        supersededBureaus: superseded.get(report.id) ?? new Set(),
        guards: null,
        corrections,
      });
      for (const item of plan.skipped) skip(item.reason);
      for (const charge of plan.charges) {
        charges.push({ ...charge, proofReportId: report.id, proofVersion: report.version });
        seen.add(charge.tradelineIdentity);
      }
    };
    for (const candidate of candidates) {
      if (candidate.joinedWithoutKey) byLikeness.push(() => claim(candidate));
      else await claim(candidate);
    }
  }
  for (const claim of byLikeness) await claim();

  const marked = legacy.numbers.length === 0 ? charges : charges.map((charge) => ({ ...charge, matchSignals: withLegacyNumbers(charge.matchSignals, legacy.numbers) }));
  const persisted = await persistBackfillCharges({ clientId, engagementId: input.engagementId, charges: marked, actorUserId: input.actorUserId, ipAddress: input.ipAddress, now: input.now });
  return { result: 'ran', created: persisted.created, skipped: [...skipped, ...persisted.skipped] };
}
