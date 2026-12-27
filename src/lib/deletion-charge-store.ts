import { encryptChargeCreditor, encryptMatchSignals, encryptUserText, readableCharge, readableMatchSignals } from '@/lib/db-encryption';
import { lockBillingEvidence } from '@/lib/billing-evidence';
import { randomUUID } from 'crypto';
import { and, asc, eq, inArray, isNull, lte, ne, or } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports, deletionCharges, disputes, paymentAuditLog, serviceEngagements } from '@/db/schema';
import type { DeletionChargeStatus, NegativeItemType } from '@/db/schema';
import { loadLockedPrices } from '@/lib/client-fee-terms-store';
import { maskAccountNumber } from '@/lib/account-mask';
import { canTransition } from '@/lib/deletion-charge-status';
import {
  assertPayPerDeleteEngagement,
  assertProofReportApproved,
  baselineUnderReview,
  disputeMissingSendDate,
  loadBillingGuards,
  loadDisputeCandidates,
  loadEngagementCandidates,
  loadNewestCoveringReport,
  type DetectionCandidate,
} from '@/lib/deletion-detection';
import {
  DUPLICATE_GUARD_STATUSES,
  candidateIdentity,
  classifyDeletion,
  compareLetters,
  duplicateChargeMessage,
  findPossibleDuplicateCharges,
  letterOf,
  letterStanding,
  sentAfterRemoval,
} from '@/lib/deletion-matching';
import { validateProofFile } from '@/lib/deletion-proof-file';
import type { ReviewReason } from '@/lib/deletion-review-reasons';
import { buildTypeChoices, typeChoicesOf, type TypeChoice } from '@/lib/deletion-type-choices';
import { deletionPriceFor } from '@/lib/fee-terms';
import { deleteFromR2, uploadToR2 } from '@/lib/r2-storage';
import { decideRoundReady } from '@/lib/round-invoice';
import { isBureauDispute } from '@/lib/dispute-policy-decision';
import { loadLiveInvoicedRounds } from '@/lib/round-invoice-rounds';
import type { SpecificBureau } from '@/lib/tradeline-matching';
import { logServerEvent } from '@/lib/server-logger';
import { Refused } from '@/lib/refused';

export interface PossibleDuplicateCharge {
  id: string;
  round: number;
  status: DeletionChargeStatus;
  creditorName: string;
  accountNumberMasked: string | null;
  detectedAt: Date;
}

type Refusal = {
  result: 'rejected';
  status: 400 | 404 | 409;
  code: string;
  error: string;
  possibleDuplicates?: PossibleDuplicateCharge[];
};
const refuse = (status: Refusal['status'], code: string, error: string, possibleDuplicates?: PossibleDuplicateCharge[]): Refusal =>
  possibleDuplicates ? { result: 'rejected', status, code, error, possibleDuplicates } : { result: 'rejected', status, code, error };

export type ReviewDecision =
  | { ok: true; next: DeletionChargeStatus }
  | { ok: false; code: 'INVALID_TRANSITION' | 'REASON_REQUIRED' | 'ACKNOWLEDGEMENT_REQUIRED'; error: string };

export function decideReview(input: {
  status: DeletionChargeStatus;
  action: 'verify' | 'reject';
  reason: string | null;
  acknowledgedFlag: boolean;
}): ReviewDecision {
  const next: DeletionChargeStatus = input.action === 'verify' ? 'verified' : 'rejected';
  if (!['detected', 'needs_review'].includes(input.status) || !canTransition(input.status, next)) {
    return { ok: false, code: 'INVALID_TRANSITION', error: `A ${input.status} charge cannot be ${input.action === 'verify' ? 'verified' : 'rejected'}` };
  }
  if (input.action === 'reject' && !input.reason?.trim()) {
    return { ok: false, code: 'REASON_REQUIRED', error: 'Give a reason for rejecting this deletion' };
  }
  if (input.action === 'verify' && input.status === 'needs_review' && !input.acknowledgedFlag) {
    return { ok: false, code: 'ACKNOWLEDGEMENT_REQUIRED', error: 'Confirm you checked the flagged signal before verifying' };
  }
  return { ok: true, next };
}

/** Null only when a charge has no stored evidence. Damaged evidence throws: it could hide a question staff must settle. */
function parseSignals(raw: string | null): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readableMatchSignals(raw) ?? '');
  } catch {
    // The parser's own message can quote the evidence, so it is not passed on to the log.
    throw new Error('Unreadable deletion charge match signals');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Deletion charge match signals are not an object');
  return parsed as Record<string, unknown>;
}

const REVIEW_STATUS: Record<'INVALID_TRANSITION' | 'REASON_REQUIRED' | 'ACKNOWLEDGEMENT_REQUIRED', 400 | 409> = {
  INVALID_TRANSITION: 409,
  REASON_REQUIRED: 400,
  ACKNOWLEDGEMENT_REQUIRED: 400,
};

export type ReviewChargeResult =
  | { result: 'updated'; status: DeletionChargeStatus; roundReady?: boolean; engagementId: string; round: number }
  | Refusal;

/** A hint for the auto-draft (see decideRoundReady); createRoundDraft re-reads everything under lock. */
async function isRoundReady(engagementId: string, round: number): Promise<boolean> {
  const charges = await db
    .select({
      disputeRound: deletionCharges.disputeRound,
      status: deletionCharges.status,
      invoiceLineItemId: deletionCharges.invoiceLineItemId,
      reinsertionFlaggedAt: deletionCharges.reinsertionFlaggedAt,
    })
    .from(deletionCharges)
    .where(and(eq(deletionCharges.serviceEngagementId, engagementId), lte(deletionCharges.disputeRound, round)));
  const liveInvoicedRounds = await loadLiveInvoicedRounds(db, engagementId);
  if (!decideRoundReady({ round, charges, liveInvoicedRounds, allDisputesAnswered: true })) return false;
  const roundDisputes = await db
    .select({
      responseReceivedAt: disputes.responseReceivedAt,
      escalationPath: disputes.escalationPath,
      disputeType: disputes.disputeType,
      methodology: disputes.methodology,
      policyDecision: disputes.policyDecision,
    })
    .from(disputes)
    .where(and(eq(disputes.serviceEngagementId, engagementId), round === 1 ? or(eq(disputes.round, 1), isNull(disputes.round)) : eq(disputes.round, round)));
  // Only a bureau owes an answer on the clock; a company letter or CFPB complaint never holds the draft back.
  return roundDisputes.every((dispute) => !isBureauDispute(dispute) || dispute.responseReceivedAt !== null);
}

/** For comparing charges only: a name that can't be decrypted becomes null, so one bad row can't stop every verification. */
function withReadableName<T extends { id: string; creditorName: string }>(charge: T): Omit<T, 'creditorName'> & { creditorName: string | null } {
  try {
    return readableCharge(charge);
  } catch {
    logServerEvent({ level: 'warn', event: 'deletion_charge.creditor_name_unreadable', resourceType: 'deletion_charge', resourceId: charge.id });
    return { ...charge, creditorName: null };
  }
}

export async function reviewCharge(input: {
  chargeId: string;
  clientId: string;
  action: 'verify' | 'reject';
  reason: string | null;
  acknowledgedFlag: boolean;
  /** Type chosen by staff when the account had more than one negative item type at this bureau. */
  chosenItemType?: NegativeItemType;
  /** Ids of the possible duplicates staff were shown and confirmed are other accounts. */
  confirmedDifferentFrom?: readonly string[];
  actorUserId: string;
  ipAddress: string | null;
  now: Date;
}): Promise<ReviewChargeResult> {
  const notFound = () => refuse(404, 'CHARGE_NOT_FOUND', 'Deletion charge not found');
  let engagementId = '';
  let round = 1;
  let finalStatus: DeletionChargeStatus;
  try {
    const outcome = await db.transaction(async (tx) => {
      const [peek] = await tx
        .select({ clientId: deletionCharges.clientId, proofKind: deletionCharges.proofKind, proofReportId: deletionCharges.proofReportId })
        .from(deletionCharges)
        .where(eq(deletionCharges.id, input.chargeId))
        .limit(1);
      if (!peek || peek.clientId !== input.clientId) throw new Refused(notFound());

      // Global lock order: credit_reports -> service_engagements (ordered by id) -> deletion_charges.
      if (input.action === 'verify' && peek.proofKind === 'report_absence' && peek.proofReportId) {
        await tx.select({ id: creditReports.id }).from(creditReports).where(eq(creditReports.id, peek.proofReportId)).for('update').limit(1);
      }
      if (input.action === 'verify') {
        await tx
          .select({ id: serviceEngagements.id })
          .from(serviceEngagements)
          .where(eq(serviceEngagements.clientId, input.clientId))
          .orderBy(asc(serviceEngagements.id))
          .for('update');
      }
      const [charge] = await tx
        .select({
          id: deletionCharges.id,
          clientId: deletionCharges.clientId,
          serviceEngagementId: deletionCharges.serviceEngagementId,
          bureau: deletionCharges.bureau,
          creditorName: deletionCharges.creditorName,
          accountNumberMasked: deletionCharges.accountNumberMasked,
          itemType: deletionCharges.itemType,
          amountCents: deletionCharges.amountCents,
          disputeRound: deletionCharges.disputeRound,
          status: deletionCharges.status,
          matchSignals: deletionCharges.matchSignals,
        })
        .from(deletionCharges)
        .where(eq(deletionCharges.id, input.chargeId))
        .for('update')
        .limit(1);
      if (!charge || charge.clientId !== input.clientId) throw new Refused(notFound());

      const decision = decideReview({ status: charge.status, action: input.action, reason: input.reason, acknowledgedFlag: input.acknowledgedFlag });
      if (!decision.ok) throw new Refused(refuse(REVIEW_STATUS[decision.code], decision.code, decision.error));

      let possibleDuplicateIds: string[] = [];
      let selectedChoice: TypeChoice | null = null;
      if (input.action === 'verify') {
        const eligible = await assertPayPerDeleteEngagement(charge.serviceEngagementId, charge.clientId);
        if (!eligible.ok) {
          throw new Refused(refuse(409, eligible.reason === 'engagement_not_found' ? 'ENGAGEMENT_NOT_FOUND' : 'NOT_PAY_PER_DELETE', 'This client is not billed per deletion, so the charge cannot be verified'));
        }
        const proof = await assertProofReportApproved(tx, charge.id);
        if (!proof.ok) {
          if (proof.reason === 'proof_required') {
            throw new Refused(refuse(409, 'PROOF_REQUIRED', 'This deletion has no proof on file. Reject it, then record the bureau letter that shows the item was removed'));
          }
          throw new Refused(refuse(409, proof.reason === 'charge_not_found' ? 'CHARGE_NOT_FOUND' : 'PROOF_REPORT_NOT_APPROVED', 'The report that proves this deletion is no longer approved'));
        }
        let evidence: Record<string, unknown> | null;
        let choices: TypeChoice[] | null;
        try {
          evidence = parseSignals(charge.matchSignals);
          choices = typeChoicesOf(evidence);
        } catch (error) {
          logServerEvent({ level: 'error', event: 'deletion_charge.match_signals_unreadable', resourceType: 'deletion_charge', resourceId: charge.id, error });
          throw new Refused(refuse(409, 'MATCH_EVIDENCE_UNREADABLE', 'The match evidence for this deletion cannot be read, so it cannot be verified. Reject it, or have the record repaired first'));
        }
        const flagged = evidence?.proofReportRejected === true;
        if (flagged && !input.acknowledgedFlag) {
          throw new Refused(refuse(400, 'ACKNOWLEDGEMENT_REQUIRED', 'The proof report was rejected; confirm you checked the flagged signal before verifying'));
        }
        if (choices) {
          if (!input.chosenItemType) {
            throw new Refused(refuse(400, 'ITEM_TYPE_REQUIRED', 'This account has more than one type. Choose which one sets the price'));
          }
          const matched = choices.find((choice) => choice.itemType === input.chosenItemType);
          if (!matched) {
            throw new Refused(refuse(400, 'ITEM_TYPE_NOT_ALLOWED', 'That type was not on this account at this bureau. Reload and choose again'));
          }
          selectedChoice = matched;
        } else if (input.chosenItemType !== undefined) {
          throw new Refused(refuse(400, 'ITEM_TYPE_NOT_ALLOWED', 'That type was not on this account at this bureau. Reload and choose again'));
        }

        // Read after locking the client's engagements so two concurrent verifications cannot both pass.
        const otherRows = await tx
          .select({
            id: deletionCharges.id,
            clientId: deletionCharges.clientId,
            bureau: deletionCharges.bureau,
            status: deletionCharges.status,
            disputeRound: deletionCharges.disputeRound,
            creditorName: deletionCharges.creditorName,
            accountNumberMasked: deletionCharges.accountNumberMasked,
            detectedAt: deletionCharges.detectedAt,
          })
          .from(deletionCharges)
          .where(and(
            eq(deletionCharges.clientId, charge.clientId),
            eq(deletionCharges.bureau, charge.bureau),
            ne(deletionCharges.id, charge.id),
            inArray(deletionCharges.status, DUPLICATE_GUARD_STATUSES),
          ))
          .orderBy(asc(deletionCharges.disputeRound), asc(deletionCharges.detectedAt), asc(deletionCharges.id));
        const matches = findPossibleDuplicateCharges(withReadableName(charge), otherRows.map(withReadableName));
        const confirmed = new Set(input.confirmedDifferentFrom ?? []);
        if (matches.length > 0) {
          // A confirmation covers only the charges staff were shown: one that appeared since is asked about again.
          if (!matches.every((match) => confirmed.has(match.id))) {
            throw new Refused(refuse(
              409,
              'POSSIBLE_DUPLICATE_CHARGE',
              duplicateChargeMessage(matches),
              matches.map((match) => ({
                id: match.id,
                round: match.round,
                status: match.status,
                creditorName: match.creditorName ?? 'Name could not be read',
                accountNumberMasked: maskAccountNumber(match.accountNumberMasked),
                detectedAt: match.detectedAt,
              })),
            ));
          }
          possibleDuplicateIds = matches.map((match) => match.id);
        }
      }

      const verify = decision.next === 'verified';
      const updated = await tx
        .update(deletionCharges)
        .set(
          verify
            ? {
              status: decision.next,
              // Leave negativeItemId and tradelineIdentity unchanged: they identify the account for duplicate checks.
              ...(selectedChoice ? { itemType: selectedChoice.itemType, amountCents: selectedChoice.amountCents } : {}),
              verifiedById: input.actorUserId,
              verifiedAt: input.now,
              updatedAt: input.now,
            }
            : { status: decision.next, rejectedById: input.actorUserId, rejectionReason: encryptUserText(input.reason!.trim()), updatedAt: input.now },
        )
        .where(and(eq(deletionCharges.id, charge.id), eq(deletionCharges.status, charge.status)))
        .returning({ id: deletionCharges.id });
      if (updated.length === 0) throw new Refused(refuse(409, 'STATUS_CHANGED', 'This charge changed while you were reviewing it. Reload and try again'));

      await tx.insert(paymentAuditLog).values({
        id: randomUUID(),
        clientId: charge.clientId,
        action: verify ? 'deletion_charge_verified' : 'deletion_charge_rejected',
        details: JSON.stringify({
          deletion_charge_id: charge.id,
          from: charge.status,
          to: decision.next,
          ...(verify
            ? {
              acknowledged_flag: input.acknowledgedFlag,
              ...(selectedChoice
                ? {
                  chosen_item_type: {
                    from_item_type: charge.itemType,
                    to_item_type: selectedChoice.itemType,
                    from_amount_cents: charge.amountCents,
                    to_amount_cents: selectedChoice.amountCents,
                  },
                }
                : {}),
              ...(possibleDuplicateIds.length > 0
                ? { confirmed_different_account: true, possible_duplicate_charge_ids: possibleDuplicateIds }
                : {}),
            }
            : {}),
        }),
        performedById: input.actorUserId,
        ipAddress: input.ipAddress,
        createdAt: input.now,
      });
      return { status: decision.next, engagementId: charge.serviceEngagementId, round: charge.disputeRound };
    });
    finalStatus = outcome.status;
    engagementId = outcome.engagementId;
    round = outcome.round;
  } catch (error) {
    if (error instanceof Refused) return error.refusal;
    throw error;
  }
  if (input.action !== 'verify') return { result: 'updated', status: finalStatus, engagementId, round };
  // A hint only: createRoundDraft re-reads the round under lock before billing anything.
  return { result: 'updated', status: finalStatus, roundReady: await isRoundReady(engagementId, round), engagementId, round };
}

const SIGNAL_DETAIL_KEYS = ['digits', 'creditor', 'dateOpened', 'balanceWithin10Percent', 'score'] as const;
const SIGNAL_TOP_KEYS = ['kind', 'reason', 'reviewReason', 'priorReviewReason', 'legacyInvoiceNumbers', 'source', 'confidence', 'proofReportId', 'contradictingReportId', 'proofReportRejected'] as const;

function pick(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => key in source).map((key) => [key, source[key]]));
}

/** The match signals the staff UI uses. Allowlisted so a raw account number stored with the signals never leaves the server. */
export function publicMatchSignals(raw: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!raw) return null;
  const out = pick(raw, SIGNAL_TOP_KEYS);
  const detail = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? pick(value as Record<string, unknown>, SIGNAL_DETAIL_KEYS) : null);
  const signals = detail(raw.signals);
  if (signals) out.signals = signals;
  const classification = raw.classification && typeof raw.classification === 'object' && !Array.isArray(raw.classification)
    ? (raw.classification as Record<string, unknown>)
    : null;
  if (classification) {
    const safe = pick(classification, ['kind', 'reason', 'confidence']);
    const nested = detail(classification.signals);
    if (nested) safe.signals = nested;
    out.classification = safe;
  }
  const corrections = publicCorrections(raw.corrections);
  if (corrections.length > 0) out.corrections = corrections;
  return out;
}

/** Staff corrections recorded as evidence. Account numbers are masked before they leave the server. */
function publicCorrections(value: unknown): Array<{ field: string; original: string | null; corrected: string | null; reason: string | null; at: string | null }> {
  if (!Array.isArray(value)) return [];
  const text = (entry: unknown) => (typeof entry === 'string' ? entry : null);
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const record = entry as Record<string, unknown>;
    const field = text(record.field);
    if (!field) return [];
    const shown = (raw: unknown) => (field === 'account_number' ? maskAccountNumber(text(raw)) : text(raw));
    return [{ field, original: shown(record.original), corrected: shown(record.corrected), reason: text(record.reason), at: text(record.at) }];
  });
}

export interface ChargeView {
  id: string;
  bureau: SpecificBureau;
  creditorName: string;
  accountNumberMasked: string | null;
  itemType: NegativeItemType;
  amountCents: number;
  status: DeletionChargeStatus;
  disputeRound: number;
  proofKind: 'report_absence' | 'bureau_letter';
  matchConfidence: number | null;
  matchSignals: unknown;
  /** Priced item types on this account at this bureau when more than one disagreed. */
  typeChoices?: TypeChoice[];
  /** The stored match evidence cannot be read. Verifying is refused until it can. */
  matchSignalsUnreadable?: true;
  baselineReportId: string | null;
  proofReportId: string | null;
  proofDocumentName: string | null;
  reinsertionFlaggedAt: Date | null;
  reinsertionReportId: string | null;
  invoiceLineItemId: string | null;
  creditLineItemId: string | null;
  refundPaymentId: string | null;
  disputeId: string | null;
  serviceEngagementId: string;
}

/** For the list only: one charge whose evidence cannot be read is marked, and the others still show. */
function listedSignals(chargeId: string, raw: string | null): Pick<ChargeView, 'matchSignals' | 'typeChoices' | 'matchSignalsUnreadable'> {
  try {
    const parsed = parseSignals(raw);
    const typeChoices = typeChoicesOf(parsed);
    return {
      matchSignals: publicMatchSignals(parsed),
      ...(typeChoices ? { typeChoices } : {}),
    };
  } catch (error) {
    logServerEvent({ level: 'error', event: 'deletion_charge.match_signals_unreadable', resourceType: 'deletion_charge', resourceId: chargeId, error });
    return { matchSignals: null, matchSignalsUnreadable: true };
  }
}

export async function listCharges(clientId: string): Promise<ChargeView[]> {
  const rows = await db
    .select({
      id: deletionCharges.id,
      bureau: deletionCharges.bureau,
      creditorName: deletionCharges.creditorName,
      accountNumberMasked: deletionCharges.accountNumberMasked,
      itemType: deletionCharges.itemType,
      amountCents: deletionCharges.amountCents,
      status: deletionCharges.status,
      disputeRound: deletionCharges.disputeRound,
      proofKind: deletionCharges.proofKind,
      matchConfidence: deletionCharges.matchConfidence,
      matchSignals: deletionCharges.matchSignals,
      baselineReportId: deletionCharges.baselineReportId,
      proofReportId: deletionCharges.proofReportId,
      proofDocumentName: deletionCharges.proofDocumentName,
      reinsertionFlaggedAt: deletionCharges.reinsertionFlaggedAt,
      reinsertionReportId: deletionCharges.reinsertionReportId,
      invoiceLineItemId: deletionCharges.invoiceLineItemId,
      creditLineItemId: deletionCharges.creditLineItemId,
      refundPaymentId: deletionCharges.refundPaymentId,
      disputeId: deletionCharges.disputeId,
      serviceEngagementId: deletionCharges.serviceEngagementId,
    })
    .from(deletionCharges)
    .where(eq(deletionCharges.clientId, clientId))
    .orderBy(asc(deletionCharges.disputeRound), asc(deletionCharges.createdAt));
  return rows.map((row) => ({
    ...readableCharge(row),
    accountNumberMasked: maskAccountNumber(row.accountNumberMasked),
    ...listedSignals(row.id, row.matchSignals),
  }));
}

type LetterPlan = {
  candidate: DetectionCandidate;
  identity: string;
  status: 'detected' | 'needs_review';
  amountCents: number;
  matchSignals: string;
};

/** One account at one bureau a results letter can prove was removed. */
export type LetterItem = { disputeId: string; negativeItemId?: string; bureau?: SpecificBureau };

export type LetterTarget = { disputeId: string; negativeItemId: string; bureau: SpecificBureau; round: number; creditorName: string; accountNumberMasked: string | null };
export type ListLetterTargetsResult =
  | { result: 'listed'; items: LetterTarget[]; missingSendDate: number; underReview: number; unreadable: number }
  | Refusal;

/**
 * What staff can pick when they upload a bureau's results letter: every disputed account at every bureau that has no
 * live charge. A combined letter gives one entry for each account, a letter to a company one for each bureau.
 */
export async function listLetterTargets(input: { clientId: string; engagementId: string }): Promise<ListLetterTargetsResult> {
  const eligible = await assertPayPerDeleteEngagement(input.engagementId, input.clientId);
  if (!eligible.ok) {
    return eligible.reason === 'engagement_not_found'
      ? refuse(404, 'ENGAGEMENT_NOT_FOUND', 'Engagement not found for this client')
      : refuse(409, 'NOT_PAY_PER_DELETE', 'This client is not billed per deletion, so bureau letter proof cannot create charges');
  }
  const { candidates, skipped } = await loadEngagementCandidates(input.engagementId);
  const existing = await db
    .select({ identity: deletionCharges.tradelineIdentity, status: deletionCharges.status })
    .from(deletionCharges)
    .where(eq(deletionCharges.serviceEngagementId, input.engagementId));
  const taken = new Set(existing.filter((row) => row.status !== 'rejected').map((row) => row.identity));
  const listed = new Set<string>();
  const items: LetterTarget[] = [];
  const guards = await loadBillingGuards(input.engagementId);
  const ordered = candidates.filter((entry) => !sentAfterRemoval(entry, candidates, guards))
    .sort((a, b) => Number(a.joinedWithoutKey ?? false) - Number(b.joinedWithoutKey ?? false) || compareLetters(letterOf(a), letterOf(b), guards));
  for (const candidate of ordered) {
    // Several letters can cover one account and bureau; the earliest sent that can be billed comes first and is the one offered.
    const { identity, isIn } = candidateIdentity(candidate);
    if (isIn(taken) || listed.has(identity)) continue;
    listed.add(identity);
    items.push({
      disputeId: candidate.disputeId,
      negativeItemId: candidate.negativeItemId,
      bureau: candidate.bureau,
      round: candidate.disputeRound,
      creditorName: candidate.baseline.creditorName,
      accountNumberMasked: maskAccountNumber(candidate.baseline.accountNumber),
    });
  }
  const count = (reason: string) => new Set(skipped.filter((skip) => skip.reason === reason).map((skip) => skip.negativeItemId)).size;
  return { result: 'listed', items, missingSendDate: count('missing_send_date'), underReview: count('baseline_report_under_review'), unreadable: count('billing_evidence_unreadable') };
}

export type LetterSkip = { disputeId: string; reason: 'duplicate_tradeline' | 'already_charged' };
export type RecordLetterProofResult = { result: 'created'; created: number; needsReview: number; skipped: LetterSkip[] } | Refusal;

export async function recordLetterProof(input: {
  clientId: string;
  engagementId: string;
  file: { buffer: Buffer; name: string; type: string };
  items: LetterItem[];
  actorUserId: string;
  ipAddress: string | null;
  now: Date;
}): Promise<RecordLetterProofResult> {
  const fileCheck = validateProofFile({ name: input.file.name, type: input.file.type, size: input.file.buffer.length });
  if (!fileCheck.ok) return refuse(400, 'INVALID_FILE', fileCheck.error);
  const items = [...new Map(input.items.map((item) => [`${item.disputeId}|${item.negativeItemId ?? ''}|${item.bureau ?? ''}`, item])).values()];
  if (items.length === 0) return refuse(400, 'ITEMS_REQUIRED', 'Pick at least one item the letter covers');

  const eligible = await assertPayPerDeleteEngagement(input.engagementId, input.clientId);
  if (!eligible.ok) {
    return eligible.reason === 'engagement_not_found'
      ? refuse(404, 'ENGAGEMENT_NOT_FOUND', 'Engagement not found for this client')
      : refuse(409, 'NOT_PAY_PER_DELETE', 'This client is not billed per deletion, so bureau letter proof cannot create charges');
  }
  const prices = await loadLockedPrices(input.engagementId);
  if (!prices) return refuse(409, 'FEE_TERMS_NOT_LOCKED', 'Fee terms are not locked for this engagement');

  const guards = await loadBillingGuards(input.engagementId);
  const { candidates: all, skipped: unchecked } = await loadEngagementCandidates(input.engagementId);
  const billable = new Set(all.filter((entry) => letterStanding(letterOf(entry), guards) === 0 && !entry.joinedWithoutKey && !sentAfterRemoval(entry, all, guards))
    .map((entry) => candidateIdentity(entry).identity));
  const plans = new Map<string, LetterPlan>();
  const skipped: LetterSkip[] = [];
  const coverCache = new Map<SpecificBureau, Awaited<ReturnType<typeof loadNewestCoveringReport>>>();
  for (const { disputeId, negativeItemId, bureau } of items) {
    const matching = (await loadDisputeCandidates(disputeId, input.engagementId, { negativeItemId, bureau })).filter((entry) =>
      (!negativeItemId || entry.negativeItemId === negativeItemId) && (!bureau || entry.bureau === bureau));
    // One dispute can cover several accounts or bureaus; the letter must never bill one staff did not pick.
    if (matching.length > 1) return refuse(400, 'ITEM_AMBIGUOUS', 'Pick which account and bureau the letter covers');
    const candidate = matching[0];
    if (!candidate && await baselineUnderReview(disputeId, input.engagementId)) {
      return refuse(409, 'BASELINE_REPORT_UNDER_REVIEW', 'The original report for a selected item is awaiting review. Approve or reject it, then try again.');
    }
    if (!candidate && await disputeMissingSendDate(disputeId, input.engagementId)) {
      return refuse(409, 'MISSING_SEND_DATE', 'A selected item\'s dispute has no recorded send date. Record when it was sent, then try again.');
    }
    if (!candidate) return refuse(404, 'DISPUTE_NOT_FOUND', 'A selected item is not a disputed item in this client\'s engagement');
    const amountCents = deletionPriceFor(prices, candidate.itemType);
    if (!Number.isInteger(amountCents) || amountCents <= 0) return refuse(409, 'FEE_TERMS_NOT_LOCKED', 'Fee terms have no price for a selected item');
    const typeChoices = buildTypeChoices(candidate.itemTypes, prices);
    if (typeChoices === 'invalid_price') return refuse(409, 'FEE_TERMS_NOT_LOCKED', 'Fee terms have no price for a selected item');

    const { identity, computed, isIn } = candidateIdentity(candidate);
    // A letter sent before the fee terms gives way to a later one that can be billed, so it must not set the round.
    if (sentAfterRemoval(candidate, all, guards)) {
      return refuse(409, 'EARLIER_LETTER_APPLIES', 'An earlier letter already had a selected item removed and is the one to bill. Reopen this window and pick the item again.');
    }
    if (letterStanding(letterOf(candidate), guards) > 0) {
      if (isIn(billable)) return refuse(409, 'LATER_LETTER_APPLIES', 'A later letter covers a selected item and is the one to bill. Reopen this window and pick the item again.');
    }

    if (!coverCache.has(candidate.bureau)) coverCache.set(candidate.bureau, await loadNewestCoveringReport(input.clientId, candidate.bureau));
    const report = coverCache.get(candidate.bureau) ?? null;
    const baselineTime = candidate.baselineReportDate?.getTime();
    const newer = report !== null
      && report.id !== candidate.baselineReportId
      && (baselineTime === undefined || Number.isNaN(baselineTime) || report.reportDate.getTime() > baselineTime);

    const reviewReasons: ReviewReason[] = [];
    const signals: Record<string, unknown> & { reason?: ReviewReason; reviewReason?: ReviewReason; priorReviewReason?: ReviewReason } = {
      source: 'bureau_letter',
      accountNumberCompared: candidate.baseline.accountNumber,
      ...(typeChoices ? { typeChoices } : {}),
    };
    if (newer && report) {
      const result = classifyDeletion({ baseline: candidate.baseline, bureau: candidate.bureau, newRows: report.rows });
      if (result.kind === 'present') {
        reviewReasons.push('letter_contradicted_by_report');
        signals.reason = 'letter_contradicted_by_report';
        signals.contradictingReportId = report.id;
        signals.classification = result;
      }
    }
    const typesDisagree = typeChoices !== null;
    if (candidate.joinedWithoutKey) reviewReasons.push('joined_without_key');
    // A manual item has no parsed baseline to compare; staff check it by hand.
    if (candidate.manual) reviewReasons.push('manual_item');
    if (candidate.notNegativeAtBureau) reviewReasons.push('not_negative_at_bureau');
    if (typesDisagree) reviewReasons.push('item_types_disagree');
    if (!computed && !candidate.manual) reviewReasons.push('no_tradeline_identity');
    // This letter would give way to a later one that can be billed, but one at this bureau could not be read.
    if (letterStanding(letterOf(candidate), guards) > 0 && unchecked.some((skip) => skip.reason === 'billing_evidence_unreadable' && skip.bureau === candidate.bureau)) {
      reviewReasons.push('other_letter_unreadable');
    }
    // Settling the first question must not hide a second one, such as a doubtful price.
    if (reviewReasons[0]) signals.reviewReason = reviewReasons[0];
    if (reviewReasons[1]) signals.priorReviewReason = typesDisagree && reviewReasons[0] !== 'item_types_disagree' ? 'item_types_disagree' : reviewReasons[1];
    const status: LetterPlan['status'] = reviewReasons.length > 0 ? 'needs_review' : 'detected';
    const plan: LetterPlan = { candidate, identity, status, amountCents, matchSignals: JSON.stringify(signals) };
    // Two disputes on one tradeline are one charge; the earliest letter sent wins (then the earliest round).
    const existing = plans.get(identity);
    if (existing && compareLetters(letterOf(existing.candidate), letterOf(candidate), guards) <= 0) {
      skipped.push({ disputeId, reason: 'duplicate_tradeline' });
    } else {
      if (existing) skipped.push({ disputeId: existing.candidate.disputeId, reason: 'duplicate_tradeline' });
      plans.set(identity, plan);
    }
  }

  const uploaded = await uploadToR2(input.file.buffer, input.file.name, input.file.type, `deletion-proof/${input.clientId}`);

  try {
    const outcome = await db.transaction(async (tx) => {
    await lockBillingEvidence(tx, input.clientId, [
      ...Array.from(plans.values(), ({ candidate }) => ({ id: candidate.baselineReportId, version: candidate.baselineVersion })),
      ...Array.from(coverCache.values()).flatMap(report => report ? [{ id: report.id, version: report.version }] : []),
    ]);
    // Read after the baseline reports are locked. The unique index covers one identity; this also finds a live charge
    // recorded under another item of the same account.
    const charged = new Set((await tx.select({ identity: deletionCharges.tradelineIdentity, status: deletionCharges.status })
      .from(deletionCharges).where(eq(deletionCharges.serviceEngagementId, input.engagementId)))
      .filter((row) => row.status !== 'rejected').map((row) => row.identity));
    let created = 0;
    let needsReview = 0;
    for (const plan of plans.values()) {
      if (candidateIdentity(plan.candidate).isIn(charged)) {
        skipped.push({ disputeId: plan.candidate.disputeId, reason: 'already_charged' });
        continue;
      }
      const id = randomUUID();
      const rows = await tx
        .insert(deletionCharges)
        .values({
          id,
          clientId: input.clientId,
          serviceEngagementId: input.engagementId,
          negativeItemId: plan.candidate.negativeItemId,
          bureau: plan.candidate.bureau,
          tradelineIdentity: plan.identity,
          disputeId: plan.candidate.disputeId,
          disputeRound: plan.candidate.disputeRound,
          itemType: plan.candidate.itemType,
          creditorName: encryptChargeCreditor(plan.candidate.baseline.creditorName),
          accountNumberMasked: maskAccountNumber(plan.candidate.baseline.accountNumber),
          amountCents: plan.amountCents,
          status: plan.status,
          proofKind: 'bureau_letter',
          baselineReportId: plan.candidate.baselineReportId,
          proofReportId: null,
          proofDocumentUrl: uploaded.key,
          proofDocumentName: input.file.name,
          matchSignals: encryptMatchSignals(plan.matchSignals),
          detectedAt: input.now,
          createdAt: input.now,
          updatedAt: input.now,
        })
        .onConflictDoNothing()
        .returning({ id: deletionCharges.id });
      if (rows.length === 0) {
        skipped.push({ disputeId: plan.candidate.disputeId, reason: 'already_charged' });
        continue;
      }
      created += 1;
      if (plan.status === 'needs_review') needsReview += 1;
      await tx.insert(paymentAuditLog).values({
        id: randomUUID(),
        clientId: input.clientId,
        action: 'deletion_charge_detected',
        details: JSON.stringify({
          deletion_charge_id: id,
          tradeline_identity: plan.identity,
          status: plan.status,
          amount_cents: plan.amountCents,
          proof_kind: 'bureau_letter',
          proof_document: uploaded.key,
        }),
        performedById: input.actorUserId,
        ipAddress: input.ipAddress,
        createdAt: input.now,
      });
    }
    return { result: 'created' as const, created, needsReview, skipped };
    });
    if (outcome.created === 0) await discardUpload(uploaded.key);
    return outcome;
  } catch (error) {
    await discardUpload(uploaded.key);
    throw error;
  }
}

/** Best effort: an upload nothing references is removed; a failure here must not mask the real result. */
async function discardUpload(key: string): Promise<void> {
  try {
    await deleteFromR2(key);
  } catch {
    // The orphaned object is harmless; it is never linked from a charge.
  }
}
