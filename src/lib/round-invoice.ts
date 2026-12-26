import type { DeletionChargeStatus, NegativeItemType } from '@/db/schema';
import { ITEM_TYPE_LABEL } from '@/lib/fee-terms';
import { bureauName } from '@/lib/item-timeline';
import type { SpecificBureau } from '@/lib/tradeline-matching';

/** A verified charge ready to bill, at its frozen price. */
export interface BillableCharge { id: string; creditorName: string; itemType: NegativeItemType; bureau: SpecificBureau; amountCents: number }
/** A reversed charge whose credit has not been applied or refunded yet. */
export interface OpenCredit { chargeId: string; creditorName: string; bureau: SpecificBureau; amountCents: number }
export interface ComposedLine { kind: 'deletion' | 'reinsertion_credit'; description: string; amountCents: number; deletionChargeId: string }

export function lineDescription(charge: { creditorName: string; itemType: NegativeItemType; bureau: SpecificBureau }): string {
  return `${charge.creditorName}, ${ITEM_TYPE_LABEL[charge.itemType]}, ${bureauName(charge.bureau)}`;
}

/**
 * One deletion line per charge, then credits in order while the total stays above zero.
 * A credit that would bring the total to zero or below is left open for a later invoice.
 */
export function composeRoundLines(charges: BillableCharge[], credits: OpenCredit[]): { lines: ComposedLine[]; totalCents: number; appliedCreditChargeIds: string[] } {
  const lines: ComposedLine[] = charges.map((charge) => ({
    kind: 'deletion',
    description: lineDescription(charge),
    amountCents: charge.amountCents,
    deletionChargeId: charge.id,
  }));
  let totalCents = charges.reduce((sum, charge) => sum + charge.amountCents, 0);
  const appliedCreditChargeIds: string[] = [];
  for (const credit of credits) {
    if (totalCents - credit.amountCents <= 0) continue;
    totalCents -= credit.amountCents;
    appliedCreditChargeIds.push(credit.chargeId);
    lines.push({
      kind: 'reinsertion_credit',
      description: `Credit: ${credit.creditorName} reappeared on ${bureauName(credit.bureau)}`,
      amountCents: -credit.amountCents,
      deletionChargeId: credit.chargeId,
    });
  }
  return { lines, totalCents, appliedCreditChargeIds };
}

/** What the round rules read about a charge. */
export interface RoundChargeFact {
  disputeRound: number;
  status: DeletionChargeStatus;
  invoiceLineItemId: string | null;
  reinsertionFlaggedAt: Date | null;
}

/**
 * A charge bills on round `round`'s invoice when it is verified, not on any invoice, not flagged as
 * reinserted, and either belongs to that round or to an earlier round whose invoice is already live
 * (a late verification goes on the next round's invoice). An earlier round with no live invoice
 * bills its own charges on its own draft.
 */
export function isBillableInRound(charge: RoundChargeFact, round: number, liveInvoicedRounds: ReadonlySet<number>): boolean {
  if (charge.status !== 'verified' || charge.invoiceLineItemId !== null || charge.reinsertionFlaggedAt !== null) return false;
  return charge.disputeRound === round || (charge.disputeRound < round && liveInvoicedRounds.has(charge.disputeRound));
}

/**
 * Late-removals invoices store a negative sequence number (-1, -2, ...) in `invoices.dispute_round`.
 * That keeps the `invoices_one_live_per_round` unique index working without a schema migration, while
 * leaving positive dispute rounds and dispute-cycle numbering untouched.
 */
export function isLateRemovalsInvoice(disputeRound: number | null): boolean {
  return disputeRound !== null && disputeRound < 0;
}

/** Next negative sequence number (-1, -2, ...) below every existing late-removals invoice (void included). */
export function nextLateRemovalsNumber(existing: Iterable<number | null>): number {
  let lowest = 0;
  for (const value of existing) {
    if (value !== null && value < lowest) lowest = value;
  }
  return lowest - 1;
}

/** Staff-facing label for a round or late-removals invoice; never exposes a negative number. */
export function roundInvoiceLabel(disputeRound: number | null): string | null {
  if (isLateRemovalsInvoice(disputeRound)) return 'Late removals';
  if (disputeRound !== null && disputeRound > 0) return `Round ${disputeRound}`;
  return null;
}

/**
 * A charge qualifies for a late-removals invoice when it is verified, not on any invoice line, not
 * flagged as reinserted, and its own positive round already has an issued (neither draft nor void) invoice.
 */
export function isBillableLate(charge: RoundChargeFact, issuedRounds: ReadonlySet<number>): boolean {
  if (charge.status !== 'verified' || charge.invoiceLineItemId !== null || charge.reinsertionFlaggedAt !== null) return false;
  return charge.disputeRound > 0 && issuedRounds.has(charge.disputeRound);
}

/**
 * A round is ready to draft when it has no live invoice yet, nothing of its own awaits review, something
 * is billable on it, and every dispute in it has a response. A charge verified late in an already-invoiced
 * round is not drafted now: it waits, verified and unbilled, for the next round's draft.
 */
export function decideRoundReady(input: {
  round: number;
  charges: RoundChargeFact[];
  liveInvoicedRounds: ReadonlySet<number>;
  allDisputesAnswered: boolean;
}): boolean {
  if (input.liveInvoicedRounds.has(input.round)) return false;
  const pendingReview = input.charges.some((charge) =>
    charge.disputeRound === input.round && (charge.status === 'detected' || charge.status === 'needs_review'));
  if (pendingReview) return false;
  if (!input.charges.some((charge) => isBillableInRound(charge, input.round, input.liveInvoicedRounds))) return false;
  return input.allDisputesAnswered;
}
