import { randomUUID } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { bankAuthorizations, invoicePayments, invoices, paymentAttempts, paymentAuditLog } from '@/db/schema';
import { applyLedgerCommand } from '@/lib/billing-store';
import { revokeBankAuthorization } from '@/lib/payments/authorization-store';
import { getPaymentsConfig } from '@/lib/payments/config';
import { holdExpiresAt } from '@/lib/payments/hold';
import { loadOutstandingBalanceCents } from '@/lib/payments/invoice-balance';
import { notifyPaymentReturned, notifyPaymentSettled } from '@/lib/payments/notices';
import { classifyReturn, RETURN_REASONS } from '@/lib/payments/return-reasons';

type Actor = { actorUserId: string; ipAddress: string | null; now: Date };

export type OutcomeResult =
  | { result: 'ok' }
  | { result: 'rejected'; code: 'NOT_FOUND' | 'WRONG_STATE' | 'LEDGER_REJECTED' | 'RETURN_CODE_REQUIRED' | 'BALANCE_CHANGED'; reason: string };

const notFound: OutcomeResult = { result: 'rejected', code: 'NOT_FOUND', reason: 'Attempt not found' };
const wrongState = (needed: string): OutcomeResult => ({ result: 'rejected', code: 'WRONG_STATE', reason: `This attempt must be ${needed} first` });

async function loadAttempt(attemptId: string, clientId: string) {
  const [attempt] = await db
    .select({
      id: paymentAttempts.id,
      invoiceId: paymentAttempts.invoiceId,
      clientId: paymentAttempts.clientId,
      authorizationId: paymentAttempts.authorizationId,
      method: paymentAttempts.method,
      amountCents: paymentAttempts.amountCents,
      status: paymentAttempts.status,
      revealOpenedAt: paymentAttempts.revealOpenedAt,
      invoiceNumber: invoices.invoiceNumber,
      invoiceStatus: invoices.status,
      invoiceAmount: invoices.amount,
      authorizationStatus: bankAuthorizations.status,
    })
    .from(paymentAttempts)
    .innerJoin(invoices, eq(invoices.id, paymentAttempts.invoiceId))
    .innerJoin(bankAuthorizations, eq(bankAuthorizations.id, paymentAttempts.authorizationId))
    .where(and(eq(paymentAttempts.id, attemptId), eq(paymentAttempts.clientId, clientId)))
    .limit(1);
  return attempt ?? null;
}

type Attempt = NonNullable<Awaited<ReturnType<typeof loadAttempt>>>;

function audit(attempt: Attempt, action: string, details: Record<string, unknown>, actor: Actor) {
  return db.insert(paymentAuditLog).values({
    id: randomUUID(),
    clientId: attempt.clientId,
    invoiceId: attempt.invoiceId,
    action,
    details: JSON.stringify({ attempt_id: attempt.id, ...details }),
    performedById: actor.actorUserId,
    ipAddress: actor.ipAddress,
    createdAt: actor.now,
  });
}

/** Moves one attempt between states only if it is still in `from`, so two clicks cannot both win. */
async function transition(attempt: Attempt, from: 'pending' | 'submitted', values: Record<string, unknown>, now: Date): Promise<boolean> {
  const rows = await db
    .update(paymentAttempts)
    .set({ ...values, updatedAt: now })
    .where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, from)))
    .returning({ id: paymentAttempts.id });
  return rows.length === 1;
}

/** The ledger entry that recorded this attempt's money coming in, if any. Refund rows share the reference, so filter on kind. */
async function findLedgerPayment(attempt: Attempt): Promise<{ id: string } | null> {
  const [row] = await db
    .select({ id: invoicePayments.id })
    .from(invoicePayments)
    .where(
      and(
        eq(invoicePayments.invoiceId, attempt.invoiceId),
        eq(invoicePayments.reference, `attempt:${attempt.id}`),
        eq(invoicePayments.kind, 'payment'),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function markDeposited(input: { attemptId: string; clientId: string } & Actor): Promise<OutcomeResult> {
  const attempt = await loadAttempt(input.attemptId, input.clientId);
  if (!attempt) return notFound;
  if (attempt.status !== 'pending') return wrongState('pending');
  // Depositing a draft against a voided or paid invoice would move money the ledger cannot take.
  if (attempt.invoiceStatus !== 'pending') {
    return { result: 'rejected', code: 'WRONG_STATE', reason: 'The invoice is no longer open for collection' };
  }
  // A revoked or superseded authorization no longer permits taking the client's money.
  if (attempt.authorizationStatus !== 'active') {
    return { result: 'rejected', code: 'WRONG_STATE', reason: 'The bank authorization for this attempt is no longer active' };
  }
  // A manual payment recorded after the attempt was created would make this deposit overcharge.
  const balanceCents = await loadOutstandingBalanceCents(db, { id: attempt.invoiceId, amount: attempt.invoiceAmount, status: attempt.invoiceStatus });
  if (balanceCents !== attempt.amountCents) {
    return {
      result: 'rejected',
      code: 'BALANCE_CHANGED',
      reason: 'The invoice balance changed since this attempt was created. Cancel the attempt and collect again',
    };
  }
  if (!(await transition(attempt, 'pending', { status: 'submitted', submittedAt: input.now }, input.now))) return wrongState('pending');
  await audit(attempt, 'payment_attempt_submitted', {}, input);
  return { result: 'ok' };
}

export async function markSettled(input: { attemptId: string; clientId: string; receivedAt: Date } & Actor): Promise<OutcomeResult> {
  const attempt = await loadAttempt(input.attemptId, input.clientId);
  if (!attempt) return notFound;
  if (attempt.status !== 'submitted') return wrongState('deposited');

  const reference = `attempt:${attempt.id}`;
  const existing = await findLedgerPayment(attempt);

  let ledgerEntryId: string | null = existing?.id ?? null;
  if (!existing) {
    // The ledger re-checks that the invoice is payable and that the amount fits the balance.
    const applied = await applyLedgerCommand({
      invoiceId: attempt.invoiceId,
      command: {
        type: 'record_payment',
        method: attempt.method === 'ach' ? 'bank_ach' : 'check',
        amountCents: attempt.amountCents,
        receivedAt: input.receivedAt,
        reference,
        notes: null,
      },
      actorUserId: input.actorUserId,
      ipAddress: input.ipAddress,
      now: input.now,
    });
    if (applied.result === 'not_found') return notFound;
    if (applied.result === 'rejected') return { result: 'rejected', code: 'LEDGER_REJECTED', reason: applied.decision.reason };
    ledgerEntryId = applied.entryId;
  }

  if (!(await transition(attempt, 'submitted', { status: 'settled', settledAt: input.now, ledgerEntryId }, input.now))) {
    // Lost a race: another click may already have settled it (harmless), or something else moved it.
    const current = await loadAttempt(attempt.id, attempt.clientId);
    if (current?.status === 'settled') return { result: 'ok' };
    return { result: 'rejected', code: 'WRONG_STATE', reason: 'This attempt changed while it was being settled. Reload and check its status' };
  }
  await audit(attempt, 'payment_attempt_settled', { ledger_entry_id: ledgerEntryId }, input);
  await notifyPaymentSettled(attempt.clientId, attempt.invoiceId, attempt.invoiceNumber, attempt.amountCents);
  return { result: 'ok' };
}

export async function markReturned(input: { attemptId: string; clientId: string; returnCode: string } & Actor): Promise<OutcomeResult> {
  const code = input.returnCode.trim();
  if (!code) return { result: 'rejected', code: 'RETURN_CODE_REQUIRED', reason: 'Choose a return reason' };

  const attempt = await loadAttempt(input.attemptId, input.clientId);
  if (!attempt) return notFound;
  if (attempt.status !== 'submitted') return wrongState('deposited');

  // Once the ledger holds the payment, marking the attempt returned would leave money recorded against a returned draft.
  if (await findLedgerPayment(attempt)) {
    return {
      result: 'rejected',
      code: 'WRONG_STATE',
      reason: 'This payment is already recorded on the invoice. Finish settling it, then record a refund if the money came back',
    };
  }

  if (!(await transition(attempt, 'submitted', { status: 'returned', returnedAt: input.now, returnCode: code }, input.now))) {
    return wrongState('deposited');
  }
  await audit(attempt, 'payment_attempt_returned', { return_code: code }, input);

  const classification = classifyReturn(code);
  const label = RETURN_REASONS.find((reason) => reason.code === code)?.label ?? 'Returned by your bank';
  if (!classification.retryable) {
    await revokeBankAuthorization({
      authorizationId: attempt.authorizationId,
      clientId: attempt.clientId,
      by: 'system',
      reason: `Payment returned: ${label}`,
      actorUserId: input.actorUserId,
      ipAddress: input.ipAddress,
      now: input.now,
    });
  }

  const config = await getPaymentsConfig();
  const earliestRetry = classification.retryable ? holdExpiresAt(input.now, config.holdDays).toISOString().slice(0, 10) : null;
  await notifyPaymentReturned(attempt.clientId, attempt.invoiceId, attempt.invoiceNumber, attempt.amountCents, label, earliestRetry);
  return { result: 'ok' };
}

/**
 * A draft staff decided not to deposit. A failed attempt never reached the bank and does not count toward the retry limit.
 * Once a print file was opened, a paper draft may exist, so the caller must confirm it was destroyed (`paperDestroyed`).
 */
export async function cancelPending(
  input: { attemptId: string; clientId: string; reason: string; paperDestroyed?: boolean } & Actor,
): Promise<OutcomeResult> {
  const attempt = await loadAttempt(input.attemptId, input.clientId);
  if (!attempt) return notFound;
  if (attempt.status !== 'pending') return wrongState('pending');
  const printed = attempt.revealOpenedAt !== null;
  if (printed && input.paperDestroyed !== true) {
    return {
      result: 'rejected',
      code: 'WRONG_STATE',
      reason: 'A print file was opened for this attempt. Confirm the printed draft was destroyed before cancelling',
    };
  }
  if (!(await transition(attempt, 'pending', { status: 'failed', failedReason: input.reason }, input.now))) return wrongState('pending');
  await audit(attempt, 'payment_attempt_cancelled', { reason: input.reason, print_file_opened: printed, paper_destroyed: input.paperDestroyed === true }, input);
  return { result: 'ok' };
}
