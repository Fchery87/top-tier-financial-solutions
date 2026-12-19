import { effectiveCancellationDeadline } from './business-days';

type WindowAgreement = { status: string | null; signedAt?: Date | null; cancellationDeadline: Date | null };

/**
 * The CROA Cancellation Window of one agreement. The deadline is the later of the one stored at signing and the one
 * recomputed from the signing time (end of the 3rd business day, see business-days.ts), so agreements signed under
 * the older weekend-only rule can only get a longer window. Pure: no DB, no clock.
 */
export type CancellationWindowState = 'open' | 'closed' | 'not_applicable';

export function cancellationWindow(agreement: WindowAgreement, now: Date): CancellationWindowState {
  if (agreement.status !== 'signed') return 'not_applicable';
  const deadline = effectiveCancellationDeadline(agreement);
  if (!deadline) return 'not_applicable';
  return deadline.getTime() > now.getTime() ? 'open' : 'closed';
}

export type ClientCancellationRefusal = 'not_signed' | 'already_cancelled' | 'window_closed';
export type ClientCancellationDecision = { allowed: true } | { allowed: false; reason: ClientCancellationRefusal };

/**
 * Whether the client may cancel this agreement now. Only a signed agreement, and only strictly before the effective
 * deadline: max(stored deadline, deadline recomputed from the signing time), see `effectiveCancellationDeadline`. A
 * signed agreement with neither is refused rather than guessed. Pure: no DB, no clock.
 */
export function decideClientCancellation(
  agreement: WindowAgreement,
  now: Date,
): ClientCancellationDecision {
  if (agreement.status === 'cancelled') return { allowed: false, reason: 'already_cancelled' };
  if (agreement.status !== 'signed') return { allowed: false, reason: 'not_signed' };
  return cancellationWindow(agreement, now) === 'open' ? { allowed: true } : { allowed: false, reason: 'window_closed' };
}
