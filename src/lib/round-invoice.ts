import type { NegativeItemType } from '@/db/schema';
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
