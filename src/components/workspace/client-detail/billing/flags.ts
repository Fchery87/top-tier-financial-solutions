import type { Charge } from './api';

/** A reinsertion flag staff can still act on. Mirrors hasOpenFlag in src/lib/reinsertion-check.ts. */
export function isOpenReinsertionFlag(charge: Pick<Charge, 'status' | 'reinsertionFlaggedAt'>): boolean {
  return Boolean(charge.reinsertionFlaggedAt) && (charge.status === 'invoiced' || charge.status === 'verified');
}

/** A reversed charge whose reinsertion credit has been neither applied on an invoice nor settled by refund. */
export function hasOpenCredit(charge: Pick<Charge, 'status' | 'refundPaymentId' | 'creditLineItemId'>): boolean {
  return charge.status === 'reversed' && !charge.refundPaymentId && !charge.creditLineItemId;
}
