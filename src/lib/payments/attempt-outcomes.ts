import { randomUUID } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { bankAuthorizations, invoicePayments, invoices, paymentAttempts, paymentAuditLog, tasks } from '@/db/schema';
import { applyLedgerCommand } from '@/lib/billing-store';
import { decideInvoicePayable, type PayableDecision } from '@/lib/billing-readiness';
import { loadPayableFacts, lockEngagementBillingFacts } from '@/lib/billing-facts';
import { revokeBankAuthorization } from '@/lib/payments/authorization-store';
import { getPaymentsConfig } from '@/lib/payments/config';
import { holdExpiresAt } from '@/lib/payments/hold';
import { loadOutstandingBalanceCents } from '@/lib/payments/invoice-balance';
import { notifyPaymentReturned, notifyPaymentSettled } from '@/lib/payments/notices';
import { classifyReturn, RETURN_REASONS } from '@/lib/payments/return-reasons';
import { readableOptionalTextOrNotice } from '@/lib/db-encryption';

type Actor = { actorUserId: string; ipAddress: string | null; now: Date };

export type OutcomeResult =
  | { result: 'ok' }
  | { result: 'rejected'; code: 'NOT_FOUND' | 'WRONG_STATE' | 'LEDGER_REJECTED' | 'RETURN_CODE_REQUIRED' | 'BALANCE_CHANGED' | 'INVOICE_NOT_PAYABLE'; reason: string };

const notFound: OutcomeResult = { result: 'rejected', code: 'NOT_FOUND', reason: 'Attempt not found' };
const wrongState = (needed: string): OutcomeResult => ({ result: 'rejected', code: 'WRONG_STATE', reason: `This attempt must be ${needed} first` });

async function loadAttempt(attemptId: string, clientId: string) {
  const [attempt] = await db
    .select({
      id: paymentAttempts.id,
      invoiceId: paymentAttempts.invoiceId,
      serviceEngagementId: invoices.serviceEngagementId,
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
type Executor = Pick<typeof db, 'select' | 'insert' | 'update'>;

function audit(attempt: Attempt, action: string, details: Record<string, unknown>, actor: Actor, executor: Executor = db) {
  return executor.insert(paymentAuditLog).values({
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
async function transition(attempt: Attempt, from: 'pending' | 'submitted', values: Record<string, unknown>, now: Date, executor: Executor = db): Promise<boolean> {
  const rows = await executor
    .update(paymentAttempts)
    .set({ ...values, updatedAt: now })
    .where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, from)))
    .returning({ id: paymentAttempts.id });
  return rows.length === 1;
}

/** The ledger entry that recorded this attempt's money coming in, if any. Refund rows share the reference, so filter on kind. */
async function findLedgerPayment(attempt: Attempt): Promise<{ id: string; notes: string | null } | null> {
  const [row] = await db
    .select({ id: invoicePayments.id, notes: invoicePayments.notes })
    .from(invoicePayments)
    .where(
      and(
        eq(invoicePayments.invoiceId, attempt.invoiceId),
        eq(invoicePayments.reference, `attempt:${attempt.id}`),
        eq(invoicePayments.kind, 'payment'),
      ),
    )
    .limit(1);
  return row ? { ...row, notes: readableOptionalTextOrNotice(row.notes) } : null;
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

  // An attempt created before a CROA cancellation must not be deposited afterwards: payability is re-decided under the
  // same locks as every other billing write (invoice FOR UPDATE, then the engagement FOR SHARE).
  const loaded = attempt.serviceEngagementId ? await loadPayableFacts(attempt.serviceEngagementId, input.now, attempt.invoiceId) : null;

  return db.transaction(async (tx): Promise<OutcomeResult> => {
    const [locked] = await tx
      .select({ id: invoices.id, amount: invoices.amount, status: invoices.status })
      .from(invoices)
      .where(eq(invoices.id, attempt.invoiceId))
      .limit(1)
      // NO KEY UPDATE still serializes against every other invoice writer (they take FOR UPDATE or NO KEY UPDATE) but
      // not against the key-share lock a concurrent authorization revocation takes through its audit row's foreign key,
      // which would otherwise deadlock with this transaction's attempt update.
      .for('no key update');
    if (!locked || locked.status !== 'pending') {
      return { result: 'rejected', code: 'WRONG_STATE', reason: 'The invoice is no longer open for collection' };
    }

    let payable: PayableDecision = { payable: false, blockers: [{ kind: 'no_services_rendered' }] };
    if (attempt.serviceEngagementId && loaded) {
      const engagement = await lockEngagementBillingFacts(tx, attempt.serviceEngagementId);
      if (engagement) payable = decideInvoicePayable({ ...loaded.facts, engagement });
    }
    if (!payable.payable) {
      return {
        result: 'rejected',
        code: 'INVOICE_NOT_PAYABLE',
        reason: 'This invoice is no longer payable (for example the client cancelled). The attempt stays pending: cancel it instead of depositing',
      };
    }

    // A manual payment recorded after the attempt was created would make this deposit overcharge.
    const balanceCents = await loadOutstandingBalanceCents(tx, { id: locked.id, amount: locked.amount, status: locked.status });
    if (balanceCents !== attempt.amountCents) {
      return {
        result: 'rejected',
        code: 'BALANCE_CHANGED',
        reason: 'The invoice balance changed since this attempt was created. Cancel the attempt and collect again',
      };
    }
    if (!(await transition(attempt, 'pending', { status: 'submitted', submittedAt: input.now }, input.now, tx))) return wrongState('pending');
    await audit(attempt, 'payment_attempt_submitted', {}, input, tx);
    return { result: 'ok' };
  });
}

/** Written on the ledger entry of money received after the invoice stopped being payable. For humans only: a retry never reads it. */
const REFUND_REQUIRED_NOTE = 'Received after the invoice stopped being payable. Refund required.';

/** Thrown inside the settle transaction to roll it back when another click already moved the attempt. */
class SettleLostRace extends Error {}

/**
 * Whether this attempt's settle was refund-required: its deterministic refund task exists, or its settled audit row
 * carries `refund_required`. Never the ledger note text, which staff could type.
 */
async function refundWasRequired(executor: Executor, attempt: Attempt): Promise<boolean> {
  const [task] = await executor.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, `refund-task:${attempt.id}`)).limit(1);
  if (task) return true;
  const rows = await executor
    .select({ details: paymentAuditLog.details })
    .from(paymentAuditLog)
    .where(and(eq(paymentAuditLog.invoiceId, attempt.invoiceId), eq(paymentAuditLog.action, 'payment_attempt_settled')));
  return rows.some((row) => {
    try {
      const details = JSON.parse(row.details ?? '{}') as { attempt_id?: unknown; refund_required?: unknown };
      return details.attempt_id === attempt.id && details.refund_required === true;
    } catch {
      return false;
    }
  });
}

/**
 * Settles a deposited attempt. The ledger entry, the attempt transition, the audit row and (when the invoice was no
 * longer payable) the refund task commit in ONE transaction, so a crash can never leave money on the ledger without its
 * refund task or the attempt unsettled. Client notices go out only after the commit, and never for a refund-required
 * receipt. Lock order: invoice, engagement (both inside `applyLedgerCommand`), then the attempt.
 */
export async function markSettled(input: { attemptId: string; clientId: string; receivedAt: Date } & Actor): Promise<OutcomeResult> {
  const attempt = await loadAttempt(input.attemptId, input.clientId);
  if (!attempt) return notFound;
  if (attempt.status !== 'submitted') return wrongState('deposited');

  const reference = `attempt:${attempt.id}`;
  const existing = await findLedgerPayment(attempt);
  // Read the payable facts before the transaction checks out its connection: inside it every query runs on `tx`.
  // Payability is still re-decided under the invoice and engagement locks, so these facts cannot widen anything.
  const payableFacts = !existing && attempt.serviceEngagementId
    ? await loadPayableFacts(attempt.serviceEngagementId, input.now, attempt.invoiceId)
    : undefined;

  let settled: { outcome: OutcomeResult; notify: boolean };
  try {
    settled = await db.transaction(async (tx) => {
      let ledgerEntryId: string | null = existing?.id ?? null;
      // A retry whose ledger entry already exists re-derives the refund from the refund task or the audit flag.
      let refundRequired = existing ? await refundWasRequired(tx, attempt) : false;
      if (!existing) {
        // The ledger re-checks that the invoice is payable and that the amount fits the balance.
        const ledgerInput = {
          invoiceId: attempt.invoiceId,
          command: {
            type: 'record_payment' as const,
            method: attempt.method === 'ach' ? 'bank_ach' as const : 'check' as const,
            amountCents: attempt.amountCents,
            receivedAt: input.receivedAt,
            reference,
            notes: null as string | null,
          },
          actorUserId: input.actorUserId,
          ipAddress: input.ipAddress,
          now: input.now,
          tx,
          payableFacts,
        };
        let applied = await applyLedgerCommand(ledgerInput);
        if (applied.result === 'rejected' && applied.decision.code === 'INVOICE_NOT_PAYABLE') {
          // The money was genuinely received (a draft that cleared, a check that was deposited) but the invoice became
          // unpayable meanwhile (for example a client cancellation). The ledger must still show what the bank holds, so the
          // receipt is recorded anyway, and staff are told to refund it. Nothing else about payability is relaxed.
          applied = await applyLedgerCommand({
            ...ledgerInput,
            command: { ...ledgerInput.command, notes: REFUND_REQUIRED_NOTE },
            moneyAlreadyReceived: true,
          });
          if (applied.result === 'applied') refundRequired = true;
        }
        if (applied.result === 'not_found') return { outcome: notFound, notify: false };
        if (applied.result === 'rejected') {
          // Double click: the first click may have settled the attempt while this one waited on the invoice lock, so the
          // ledger now (rightly) refuses a second payment. Re-read inside the transaction and report the settled state.
          const [current] = await tx.select({ status: paymentAttempts.status }).from(paymentAttempts).where(eq(paymentAttempts.id, attempt.id)).limit(1);
          if (current?.status === 'settled') return { outcome: { result: 'ok' } as OutcomeResult, notify: false };
          return { outcome: { result: 'rejected', code: 'LEDGER_REJECTED', reason: applied.decision.reason } as OutcomeResult, notify: false };
        }
        ledgerEntryId = applied.entryId;
      }

      if (!(await transition(attempt, 'submitted', { status: 'settled', settledAt: input.now, ledgerEntryId }, input.now, tx))) {
        throw new SettleLostRace();
      }
      await audit(attempt, 'payment_attempt_settled', { ledger_entry_id: ledgerEntryId, ...(refundRequired ? { refund_required: true } : {}) }, input, tx);
      if (refundRequired) {
        // One task per attempt: the deterministic id makes a retry a no-op.
        await tx.insert(tasks).values({
          id: `refund-task:${attempt.id}`,
          clientId: attempt.clientId,
          assigneeId: null,
          createdById: null,
          title: 'Refund a payment received on a non-payable invoice',
          description: `A bank payment of ${(attempt.amountCents / 100).toFixed(2)} USD for invoice ${attempt.invoiceNumber} was received after the invoice stopped being payable (for example the client cancelled within the CROA Cancellation Window). It is recorded on the ledger. Refund it in full and confirm no fee is kept.`,
          status: 'todo',
          priority: 'urgent',
          dueDate: null,
          completedAt: null,
          visibleToClient: false,
          isBlocking: false,
          createdAt: input.now,
          updatedAt: input.now,
        }).onConflictDoNothing();
      }
      // No client notice for a refund-required receipt: the invoice is not payable, so "payment received" would be wrong.
      return { outcome: { result: 'ok' } as OutcomeResult, notify: !refundRequired };
    });
  } catch (error) {
    if (!(error instanceof SettleLostRace)) throw error;
    // Lost a race: another click may already have settled it (harmless), or something else moved it.
    const current = await loadAttempt(attempt.id, attempt.clientId);
    if (current?.status === 'settled') return { result: 'ok' };
    return { result: 'rejected', code: 'WRONG_STATE', reason: 'This attempt changed while it was being settled. Reload and check its status' };
  }

  if (settled.notify) {
    await notifyPaymentSettled(attempt.clientId, attempt.invoiceId, attempt.invoiceNumber, attempt.amountCents);
  }
  return settled.outcome;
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
