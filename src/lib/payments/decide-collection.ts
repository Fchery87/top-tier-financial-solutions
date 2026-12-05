import type { PayableDecision, SalesChannel } from '@/lib/billing-readiness';
import type { InvoiceStatus } from '@/lib/invoice-ledger';
import { HOLD_DAYS_MIN, holdExpiresAt } from '@/lib/payments/hold';
import { classifyReturn } from '@/lib/payments/return-reasons';

export type PaymentMethodKind = 'ach' | 'demand_draft';
export type AttemptStatus = 'pending' | 'submitted' | 'settled' | 'returned' | 'failed';

export const MAX_REATTEMPTS = 2;
export const RETRY_WINDOW_DAYS = 180;
const DAY_MS = 24 * 60 * 60 * 1000;

export type AttemptHistory = {
  status: AttemptStatus;
  returnCode: string | null;
  authorizationId: string;
  initiatedAt: Date;
  returnedAt: Date | null;
};

export type CollectionRefusalCode =
  | 'PAYMENTS_DISABLED'
  | 'ACH_NOT_AVAILABLE'
  | 'INVOICE_NOT_PENDING'
  | 'INVOICE_NOT_PAYABLE'
  | 'NOTICE_MISSING'
  | 'HOLD_ACTIVE'
  | 'NO_AUTHORIZATION'
  | 'DRAFT_BLOCKED_TELEMARKETING'
  | 'ATTEMPT_IN_FLIGHT'
  | 'RETURN_NOT_RETRYABLE'
  | 'RETRY_LIMIT_REACHED'
  | 'RETRY_WINDOW_PASSED'
  | 'NOTHING_TO_COLLECT';

export type CollectionInput = {
  now: Date;
  method: PaymentMethodKind;
  paymentsEnabled: boolean;
  achAvailable: boolean;
  holdDays: number;
  invoice: { status: InvoiceStatus; issuedAt: Date | null; engagementId: string | null };
  /**
   * The earliest collection date the advance notice promised (its stored date at 00:00 UTC), or null when no
   * notice is recorded for the invoice. Collection never starts before it, even if the hold setting is lowered later.
   */
  noticeEarliest: Date | null;
  balanceCents: number;
  payable: PayableDecision;
  salesChannel: SalesChannel | null;
  authorization: { id: string; engagementId: string; status: 'active' | 'revoked' | 'superseded' } | null;
  attempts: AttemptHistory[];
};

export type CollectionDecision =
  | { ok: true; amountCents: number; attemptNumber: number; holdUntil: Date; noticeSentAt: Date }
  | { ok: false; code: CollectionRefusalCode; reason: string };

function refuse(code: CollectionRefusalCode, reason: string): CollectionDecision {
  return { ok: false, code, reason };
}

/**
 * Every rule that stands between a staff click and a charge. Pure: callers load the facts and
 * hold the invoice row lock. The amount is always the exact outstanding balance; a caller never
 * supplies one. The caller checks the `payments:collect` capability before calling this.
 */
export function decideCollection(input: CollectionInput): CollectionDecision {
  const { now } = input;

  if (!input.paymentsEnabled) return refuse('PAYMENTS_DISABLED', 'Bank collection is turned off');
  if (input.method === 'ach' && !input.achAvailable) {
    return refuse('ACH_NOT_AVAILABLE', 'ACH collection is not available until a processor is connected');
  }
  if (input.invoice.status !== 'pending') {
    return refuse('INVOICE_NOT_PENDING', 'Only an issued, unpaid invoice can be collected');
  }
  if (!input.payable.payable) {
    return refuse('INVOICE_NOT_PAYABLE', 'Billing compliance checks for this invoice have not passed');
  }
  if (!input.invoice.issuedAt) {
    return refuse('NOTICE_MISSING', 'The invoice has no issue date, so no advance notice was sent');
  }
  if (!input.noticeEarliest) {
    return refuse('NOTICE_MISSING', 'No advance notice is recorded for this invoice. Re-send the notice before collecting');
  }

  const history = [...input.attempts].sort((a, b) => a.initiatedAt.getTime() - b.initiatedAt.getTime());
  const counted = history.filter((attempt) => attempt.status !== 'failed');
  const returned = counted.filter((attempt) => attempt.status === 'returned');
  const lastReturned = returned.length > 0 ? returned[returned.length - 1] : null;

  // A re-attempt needs a fresh notice: the return email states the earliest date, and the hold restarts there.
  const lastReturnTime = lastReturned ? (lastReturned.returnedAt ?? lastReturned.initiatedAt) : null;
  const noticeSentAt = lastReturnTime && lastReturnTime.getTime() > input.invoice.issuedAt.getTime()
    ? lastReturnTime
    : input.invoice.issuedAt;
  // The legal floor is enforced here, so a bad or missing holdDays can never shorten the notice period.
  const holdDays = Number.isFinite(input.holdDays) ? Math.max(input.holdDays, HOLD_DAYS_MIN) : HOLD_DAYS_MIN;
  const computedHold = holdExpiresAt(noticeSentAt, holdDays);
  // The later of the computed hold and the date the notice promised the client.
  const holdUntil = input.noticeEarliest.getTime() > computedHold.getTime() ? input.noticeEarliest : computedHold;
  if (now.getTime() < holdUntil.getTime()) {
    return refuse('HOLD_ACTIVE', `Advance notice period runs until ${holdUntil.toISOString().slice(0, 10)}`);
  }

  const authorization = input.authorization;
  if (!authorization || authorization.status !== 'active' || authorization.engagementId !== input.invoice.engagementId) {
    return refuse('NO_AUTHORIZATION', 'The client has no active bank authorization for this engagement');
  }

  if (input.method === 'demand_draft' && input.salesChannel !== 'online' && input.salesChannel !== 'in_person') {
    return refuse('DRAFT_BLOCKED_TELEMARKETING', 'Demand drafts are not allowed for telemarketing or unknown sales channels');
  }

  if (counted.some((attempt) => attempt.status === 'pending' || attempt.status === 'submitted')) {
    return refuse('ATTEMPT_IN_FLIGHT', 'Another collection attempt for this invoice is still in progress');
  }

  if (lastReturned) {
    // A never-retry return only binds the authorization it came under; a new authorization clears it.
    const boundToCurrentAuth = lastReturned.authorizationId === authorization.id;
    if (boundToCurrentAuth && !classifyReturn(lastReturned.returnCode ?? '').retryable) {
      return refuse('RETURN_NOT_RETRYABLE', 'The last return cannot be retried; the client must give a new authorization');
    }
    if (returned.length > MAX_REATTEMPTS) {
      return refuse('RETRY_LIMIT_REACHED', 'The retry limit for this invoice has been reached');
    }
    if (now.getTime() - counted[0].initiatedAt.getTime() > RETRY_WINDOW_DAYS * DAY_MS) {
      return refuse('RETRY_WINDOW_PASSED', 'The retry window for this invoice has passed');
    }
  }

  if (input.balanceCents <= 0) return refuse('NOTHING_TO_COLLECT', 'This invoice has no balance left to collect');

  return {
    ok: true,
    amountCents: input.balanceCents,
    attemptNumber: history.length + 1,
    holdUntil,
    noticeSentAt,
  };
}
