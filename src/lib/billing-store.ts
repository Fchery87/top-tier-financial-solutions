import { randomUUID } from 'crypto';
import { lockBillingEvidence, reportVersion, refuseUnreliableEvidence } from '@/lib/billing-evidence';
import { and, asc, eq, inArray, isNull, ne } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  creditReports,
  deletionCharges,
  invoiceLineItems,
  invoicePayments,
  invoices,
  paymentAttempts,
  paymentAuditLog,
  serviceEngagements,
  servicesRenderedEvents,
} from '@/db/schema';
import { CLIENT_ARCHIVED_CODE, CLIENT_ARCHIVED_MESSAGE, isClientArchived } from '@/lib/client-workspace/client-active';
import { decideInvoicePayable, type Blocker, type PayableDecision, type PayableFacts, type SalesChannel } from '@/lib/billing-readiness';
import { loadPayableFacts, lockEngagementBillingFacts, qualifyingEventFor, type LoadedPayableFacts } from '@/lib/billing-facts';
import { loadLockedPrices } from '@/lib/client-fee-terms-store';
import {
  decideLedgerCommand,
  summarizeInvoice,
  type InvoiceStatus,
  type InvoiceSummary,
  type LedgerCommand,
  type LedgerDecision,
} from '@/lib/invoice-ledger';
import { recordAdminActivity } from '@/lib/admin-activity';
import { uniqueViolationConstraint } from '@/lib/unique-violation';
import { generateInvoiceNumber, INVOICE_NUMBER_ATTEMPTS } from '@/lib/invoice-number';
import { encryptRequiredUserText, encryptUserText } from '@/lib/db-encryption';
import { releaseChargesForVoidedInvoice, settleCreditsForRefundedInvoice } from '@/lib/round-invoice-store';

export { generateInvoiceNumber, uniqueViolationConstraint };

export type CreateInvoiceInput = {
  clientId: string;
  serviceEngagementId: string;
  servicesRenderedEventId: string | null;
  invoiceServiceType: string | null;
  amountCents: unknown;
  description: string | null;
  dueDate: Date | null;
  actorUserId: string;
  ipAddress: string | null;
  now: Date;
};

export type CreateInvoiceResult =
  | { result: 'created'; id: string; invoiceNumber: string; amountCents: number }
  | { result: 'rejected'; status: 400 | 404 | 409; code: string; error: string; blockers?: Blocker[] };

export async function createInvoice(input: CreateInvoiceInput): Promise<CreateInvoiceResult> {
  if (await isClientArchived(input.clientId)) {
    return { result: 'rejected', status: 409, code: CLIENT_ARCHIVED_CODE, error: CLIENT_ARCHIVED_MESSAGE };
  }

  const [engagement] = await db
    .select({ id: serviceEngagements.id, serviceType: serviceEngagements.serviceType })
    .from(serviceEngagements)
    .where(and(eq(serviceEngagements.id, input.serviceEngagementId), eq(serviceEngagements.clientId, input.clientId)))
    .limit(1);

  if (!engagement) {
    return { result: 'rejected', status: 404, code: 'ENGAGEMENT_NOT_FOUND', error: 'Service engagement not found for client' };
  }

  if (input.invoiceServiceType === 'credit_audit' && engagement.serviceType !== 'credit_audit') {
    return {
      result: 'rejected',
      status: 400,
      code: 'CREDIT_AUDIT_ENGAGEMENT_REQUIRED',
      error: 'Credit Audit invoices require a separate Credit Audit engagement',
    };
  }

  // Credit Restoration is pay-per-deletion (ADR 0006, ADR 0010): it is billed only through a round
  // invoice built from staff-verified deletion charges, never through this single-amount path.
  if (engagement.serviceType === 'credit_restoration') {
    return {
      result: 'rejected',
      status: 409,
      code: 'ROUND_INVOICE_REQUIRED',
      error: 'Credit Restoration is billed per verified deletion. Bill the dispute round from its verified deletion charges.',
      blockers: [{ kind: 'pay_per_delete_line_unverified' }],
    };
  }

  const events = await db
    .select({
      id: servicesRenderedEvents.id,
      eventType: servicesRenderedEvents.eventType,
      occurredAt: servicesRenderedEvents.occurredAt,
    })
    .from(servicesRenderedEvents)
    .where(and(
      eq(servicesRenderedEvents.serviceEngagementId, input.serviceEngagementId),
      eq(servicesRenderedEvents.eventType, qualifyingEventFor(engagement.serviceType)),
    ))
    .orderBy(asc(servicesRenderedEvents.occurredAt));

  const invoicedEventIds = new Set((await db
    .select({ eventId: invoices.servicesRenderedEventId })
    .from(invoices)
    .where(and(eq(invoices.serviceEngagementId, input.serviceEngagementId), ne(invoices.status, 'void'))))
    .map((row) => row.eventId));

  const event = input.servicesRenderedEventId
    ? events.find((candidate) => candidate.id === input.servicesRenderedEventId)
    : events.find((candidate) => !invoicedEventIds.has(candidate.id)) ?? events[0];

  if (!event) {
    return {
      result: 'rejected',
      status: 400,
      code: 'SERVICES_RENDERED_EVENT_REQUIRED',
      error: 'A qualifying Services Rendered event is required before an invoice can become payable',
    };
  }

  if (invoicedEventIds.has(event.id)) {
    return {
      result: 'rejected',
      status: 409,
      code: 'SERVICES_RENDERED_EVENT_ALREADY_INVOICED',
      error: 'This services-rendered event already backs an open invoice',
    };
  }

  const loaded = await loadPayableFacts(input.serviceEngagementId, input.now);
  if (!loaded) {
    return { result: 'rejected', status: 404, code: 'ENGAGEMENT_NOT_FOUND', error: 'Service engagement not found for client' };
  }

  const payable = decideInvoicePayable(loaded.facts);
  if (!payable.payable) {
    return {
      result: 'rejected',
      status: 409,
      code: 'INVOICE_NOT_PAYABLE',
      error: 'This engagement cannot be invoiced yet',
      blockers: payable.blockers,
    };
  }

  const amountOverride = input.amountCents !== undefined && input.amountCents !== null;
  if (amountOverride && (typeof input.amountCents !== 'number' || !Number.isInteger(input.amountCents) || input.amountCents <= 0)) {
    return { result: 'rejected', status: 400, code: 'AMOUNT_INVALID', error: 'Amount must be a positive whole number of cents' };
  }

  // A credit audit is priced only from its locked Client Fee Terms (CROA: the client agreed to this price in
  // writing). Staff cannot bill a different amount, and cannot bill without locked terms.
  const amountCents = (await loadLockedPrices(input.serviceEngagementId))?.credit_audit;
  if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents <= 0) {
    return {
      result: 'rejected',
      status: 409,
      code: 'FEE_TERMS_REQUIRED',
      error: "Lock this engagement's fee terms with a Credit Audit price before invoicing",
    };
  }
  if (amountOverride && input.amountCents !== amountCents) {
    return {
      result: 'rejected',
      status: 409,
      code: 'AMOUNT_DIFFERS_FROM_FEE_TERMS',
      error: 'The invoice amount must equal the Credit Audit price in the locked fee terms',
    };
  }
  const amountSource = 'fee_terms';

  for (let attempt = 0; attempt < INVOICE_NUMBER_ATTEMPTS; attempt += 1) {
    const id = randomUUID();
    const invoiceNumber = generateInvoiceNumber(input.now);
    try {
      const stale = await db.transaction(async (tx) => {
        // Lock order: engagement (shared) before the new invoice rows. A client cancellation that committed after the
        // facts were read above is seen here, and one still in flight waits until this invoice commits.
        const engagement = await lockEngagementBillingFacts(tx, input.serviceEngagementId);
        const current = engagement ? decideInvoicePayable({ ...loaded.facts, engagement }) : null;
        if (!current || !current.payable) {
          return current ? current.blockers : [{ kind: 'no_services_rendered' as const }];
        }

        await tx.insert(invoices).values({
          id,
          clientId: input.clientId,
          serviceEngagementId: input.serviceEngagementId,
          servicesRenderedEventId: event.id,
          invoiceNumber,
          amount: amountCents,
          status: 'pending',
          servicesRendered: JSON.stringify({ event_id: event.id, event_type: event.eventType }),
          servicesRenderedAt: event.occurredAt,
          description: encryptUserText(input.description),
          dueDate: input.dueDate,
          createdAt: input.now,
          updatedAt: input.now,
        });

        await tx.insert(paymentAuditLog).values({
          id: randomUUID(),
          clientId: input.clientId,
          invoiceId: id,
          action: 'invoice_created',
          details: JSON.stringify({
            invoice_number: invoiceNumber,
            amount: amountCents,
            amount_source: amountSource,
            readiness_reason: 'payable_decision',
            service_engagement_id: input.serviceEngagementId,
            services_rendered_event_id: event.id,
            services_rendered_event_type: event.eventType,
            services_rendered_event_occurred_at: event.occurredAt.toISOString(),
          }),
          performedById: input.actorUserId,
          ipAddress: input.ipAddress,
          createdAt: input.now,
        });

        // Every invoice carries lines; this path only bills Credit Audits.
        await tx.insert(invoiceLineItems).values({
          id: randomUUID(),
          invoiceId: id,
          kind: 'credit_audit',
          description: encryptRequiredUserText(input.description ?? 'Credit audit', 'invoice line description'),
          amountCents,
          servicesRenderedEventId: event.id,
          createdAt: input.now,
        });
        return null;
      });
      if (stale) {
        return {
          result: 'rejected',
          status: 409,
          code: 'INVOICE_NOT_PAYABLE',
          error: 'This engagement cannot be invoiced yet',
          blockers: stale,
        };
      }
      return { result: 'created', id, invoiceNumber, amountCents };
    } catch (error) {
      const constraint = uniqueViolationConstraint(error);
      if (constraint === 'invoices_one_open_per_services_rendered_event') {
        return {
          result: 'rejected',
          status: 409,
          code: 'SERVICES_RENDERED_EVENT_ALREADY_INVOICED',
          error: 'This services-rendered event already backs an open invoice',
        };
      }
      if (constraint !== 'invoices_invoice_number_unique') throw error;
    }
  }

  throw new Error('Could not allocate a unique invoice number');
}

export type ApplyLedgerResult =
  | { result: 'not_found' }
  | { result: 'rejected'; decision: Extract<LedgerDecision, { ok: false }> }
  | { result: 'applied'; summary: InvoiceSummary; entryId: string | null };

const AUDIT_ACTION: Record<LedgerCommand['type'], string> = {
  record_payment: 'payment_recorded',
  record_refund: 'refund_recorded',
  void: 'invoice_voided',
};

type LedgerTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function applyLedgerCommand(input: {
  invoiceId: string;
  command: LedgerCommand;
  /**
   * Only for a bank attempt's own settle (`attempt:<id>` reference) whose money was genuinely received: records the
   * payment even though the invoice is no longer payable, so the ledger matches the bank. Never a way to take payment.
   */
  moneyAlreadyReceived?: boolean;
  /**
   * An outer transaction to run in. The caller must take no lock that sorts after the invoice lock before calling
   * (lock order: invoice, engagement, attempt, charges). A rejection writes nothing, so the caller may retry in the same tx.
   */
  tx?: LedgerTx;
  /**
   * With `tx`: the payable facts the caller loaded BEFORE it checked out its transaction (null when the engagement is
   * missing). Every query here then runs on `tx`, so a settle holding a pool connection never waits for a second one.
   * The locked engagement row below still re-decides payability, so stale facts cannot make a payment payable.
   */
  payableFacts?: LoadedPayableFacts | null;
  actorUserId: string;
  ipAddress: string | null;
  now: Date;
}): Promise<ApplyLedgerResult> {
  const [invoice] = await (input.tx ?? db)
    .select({ id: invoices.id, serviceEngagementId: invoices.serviceEngagementId })
    .from(invoices)
    .where(eq(invoices.id, input.invoiceId))
    .limit(1);

  if (!invoice) return { result: 'not_found' };

  let payable: PayableDecision = { payable: false, blockers: [{ kind: 'no_services_rendered' }] };
  let payableFacts: PayableFacts | null = null;
  // A settle running in the caller's transaction already holds a pool connection: it skips this second, pool-side read.
  // Its waiver is decided under the locks below (the attempt row); a receipt that does not qualify for it gets no
  // payable facts and is rejected as not payable, which is the stricter outcome.
  const settleInOuterTx = input.moneyAlreadyReceived === true && input.tx !== undefined;
  if (invoice.serviceEngagementId && !settleInOuterTx) {
    const loaded = input.payableFacts !== undefined
      ? input.payableFacts
      : await loadPayableFacts(invoice.serviceEngagementId, input.now, input.invoiceId);
    if (loaded) {
      payable = decideInvoicePayable(loaded.facts);
      payableFacts = loaded.facts;
    }
  }

  const run = <T>(work: (tx: LedgerTx) => Promise<T>): Promise<T> => (input.tx ? work(input.tx) : db.transaction(work));
  return run(async (tx) => {
    const [locked] = await tx
      .select()
      .from(invoices)
      .where(eq(invoices.id, input.invoiceId))
      .limit(1)
      .for('update');

    if (!locked) return { result: 'not_found' as const };

    // Lock order: invoice, then engagement (shared), so a client cancellation that committed after the facts were
    // read above makes a manual payment unpayable, and one in flight waits for this command to commit.
    if (locked.serviceEngagementId && payableFacts) {
      const engagement = await lockEngagementBillingFacts(tx, locked.serviceEngagementId);
      payable = engagement
        ? decideInvoicePayable({ ...payableFacts, engagement })
        : { payable: false, blockers: [{ kind: 'no_services_rendered' }] };
    }

    const entries = await tx
      .select({ kind: invoicePayments.kind, amountCents: invoicePayments.amountCents, receivedAt: invoicePayments.receivedAt })
      .from(invoicePayments)
      .where(eq(invoicePayments.invoiceId, locked.id));

    // A bank attempt froze its amount when it was created. A manual payment or a void while it is in flight
    // would let it overcharge, so both wait until it is cancelled or finished. The attempt's own settle
    // (a payment referenced `attempt:<id>` against the deposited attempt) is the one payment let through.
    if (input.command.type === 'record_payment' || input.command.type === 'void') {
      const inFlight = await tx
        .select({ id: paymentAttempts.id, status: paymentAttempts.status })
        .from(paymentAttempts)
        .where(and(eq(paymentAttempts.invoiceId, locked.id), inArray(paymentAttempts.status, ['pending', 'submitted'])));
      const command = input.command;
      const blocking = inFlight.filter((attempt) => !(
        command.type === 'record_payment' && attempt.status === 'submitted' && command.reference === `attempt:${attempt.id}`
      ));
      if (blocking.length > 0) {
        return {
          result: 'rejected' as const,
          decision: {
            ok: false as const,
            code: 'ATTEMPT_IN_FLIGHT' as const,
            reason: 'A bank payment attempt is in flight for this invoice. Cancel or finish it first',
          },
        };
      }
    }

    // The waiver is only for the attempt's own settle: lock that attempt row (invoice, engagement, then attempt) and
    // require it to belong to this invoice, to be deposited (submitted) and to match the amount. Otherwise no waiver.
    let receivedOnAttempt = false;
    if (input.moneyAlreadyReceived === true && input.command.type === 'record_payment' && input.command.reference?.startsWith('attempt:')) {
      const [attempt] = await tx
        .select({ invoiceId: paymentAttempts.invoiceId, status: paymentAttempts.status, amountCents: paymentAttempts.amountCents })
        .from(paymentAttempts)
        .where(eq(paymentAttempts.id, input.command.reference.slice('attempt:'.length)))
        .limit(1)
        .for('update');
      receivedOnAttempt = Boolean(
        attempt && attempt.invoiceId === locked.id && attempt.status === 'submitted' && attempt.amountCents === input.command.amountCents,
      );
    }
    const decision = decideLedgerCommand({
      invoice: { amountCents: locked.amount, status: (locked.status ?? 'draft') as InvoiceStatus },
      entries,
      payable: receivedOnAttempt ? { payable: true as const } : payable,
      now: input.now,
    }, input.command);

    if (!decision.ok) return { result: 'rejected' as const, decision };

    // Money committed to a reversed deletion (credited on another live invoice, or owed as an open
    // credit) must not be refunded as well, or the client is paid twice. Partial refunds count too. A full
    // refund is allowed when nothing is applied elsewhere: the settle step below then consumes the open
    // credits in this same transaction. Staff can cash out an open credit by refunding the uncommitted
    // amount and settling the credit with that refund (settle_by_refund).
    if (input.command.type === 'record_refund') {
      const { appliedCents, openCents } = await committedReversalCents(tx, locked.id);
      const netPaidCents = summarizeInvoice({ amountCents: locked.amount, status: (locked.status ?? 'draft') as InvoiceStatus }, entries).netPaidCents;
      const fullRefundOfOpenCredits = input.command.amountCents === netPaidCents && appliedCents === 0;
      if (!fullRefundOfOpenCredits && input.command.amountCents > netPaidCents - appliedCents - openCents) {
        return {
          result: 'rejected' as const,
          decision: {
            ok: false as const,
            code: 'REFUND_EXCEEDS_UNCREDITED' as const,
            reason: 'Part of this payment is owed back as a credit for a reinserted item. Refund at most the uncredited amount, then settle the credit with that refund',
          },
        };
      }
    }

    let entryId: string | null = null;
    if (decision.entry) {
      entryId = randomUUID();
      await tx.insert(invoicePayments).values({
        id: entryId,
        invoiceId: locked.id,
        clientId: locked.clientId,
        kind: decision.entry.kind,
        method: decision.entry.method,
        amountCents: decision.entry.amountCents,
        reference: decision.entry.reference,
        receivedAt: decision.entry.receivedAt,
        notes: encryptUserText(decision.entry.notes),
        recordedById: input.actorUserId,
        createdAt: input.now,
      });
    }

    const entry = decision.entry;
    const next = decision.next;
    await tx
      .update(invoices)
      .set({
        status: next.status,
        paidAt: next.status === 'paid' ? (locked.paidAt ?? entry?.receivedAt ?? input.now) : null,
        paymentMethod: entry?.kind === 'payment' ? entry.method : locked.paymentMethod,
        refundedAt: entry?.kind === 'refund' ? entry.receivedAt : locked.refundedAt,
        refundAmount: next.refundedCents > 0 ? next.refundedCents : null,
        refundReason: entry?.kind === 'refund' ? encryptUserText(entry.notes) : locked.refundReason,
        updatedAt: input.now,
      })
      .where(eq(invoices.id, locked.id));

    await tx.insert(paymentAuditLog).values({
      id: randomUUID(),
      clientId: locked.clientId,
      invoiceId: locked.id,
      action: AUDIT_ACTION[input.command.type],
      details: JSON.stringify({
        ledger_entry_id: entryId,
        method: entry?.method ?? null,
        amount_cents: entry?.amountCents ?? null,
        reference: entry?.reference ?? null,
        received_at: entry?.receivedAt.toISOString() ?? null,
        void_reason: input.command.type === 'void' ? input.command.reason : null,
        previous_status: locked.status,
        status: next.status,
        net_paid_cents: next.netPaidCents,
      }),
      performedById: input.actorUserId,
      ipAddress: input.ipAddress,
      createdAt: input.now,
    });

    // A voided invoice gives its deletions back to the next round and reopens its credits.
    if (input.command.type === 'void') {
      await releaseChargesForVoidedInvoice(tx, locked.id, input.now, { actorUserId: input.actorUserId, ipAddress: input.ipAddress });
    }

    // A fully refunded invoice has paid back its reversed deletions; their credits must not be applied again.
    if (input.command.type === 'record_refund' && entryId && next.netPaidCents === 0) {
      await settleCreditsForRefundedInvoice(tx, locked.id, entryId, input.now, { actorUserId: input.actorUserId, ipAddress: input.ipAddress });
    }

    return { result: 'applied' as const, summary: next, entryId };
  });
}

/**
 * Cents of this invoice's reversed deletions not settled by refund: `appliedCents` whose credit sits on a
 * live (non-void) invoice, `openCents` whose credit is not on any live invoice yet. Locks every such
 * charge, open or applied (invoice already locked: invoice, then charges), so a concurrent draft cannot
 * apply an open credit while the refund is decided.
 */
async function committedReversalCents(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  invoiceId: string,
): Promise<{ appliedCents: number; openCents: number }> {
  const reversed = await tx
    .select({ id: deletionCharges.id, amountCents: deletionCharges.amountCents, creditLineItemId: deletionCharges.creditLineItemId })
    .from(deletionCharges)
    .innerJoin(invoiceLineItems, eq(invoiceLineItems.id, deletionCharges.invoiceLineItemId))
    .where(and(
      eq(invoiceLineItems.invoiceId, invoiceId),
      eq(deletionCharges.status, 'reversed'),
      isNull(deletionCharges.refundPaymentId),
    ))
    .orderBy(asc(deletionCharges.id))
    .for('update');
  if (reversed.length === 0) return { appliedCents: 0, openCents: 0 };
  const creditLineIds = reversed.map((charge) => charge.creditLineItemId).filter((id): id is string => id !== null);
  const creditLines = creditLineIds.length === 0 ? [] : await tx
    .select({ id: invoiceLineItems.id, status: invoices.status })
    .from(invoiceLineItems)
    .innerJoin(invoices, eq(invoices.id, invoiceLineItems.invoiceId))
    .where(inArray(invoiceLineItems.id, creditLineIds));
  const live = new Set(creditLines.filter((line) => line.status !== 'void').map((line) => line.id));
  let appliedCents = 0;
  let openCents = 0;
  for (const charge of reversed) {
    if (charge.creditLineItemId && live.has(charge.creditLineItemId)) appliedCents += charge.amountCents;
    else openCents += charge.amountCents;
  }
  return { appliedCents, openCents };
}

export type BillingFactsPatch = {
  salesChannel?: SalesChannel | null;
  servicePeriodEndsAt?: Date | null;
  resultsAchievedAt?: Date | null;
  resultsVerificationReportId?: string | null;
};

export type UpdateBillingFactsResult =
  | { result: 'not_found' }
  | { result: 'rejected'; error: string; status?: number; code?: string }
  | { result: 'updated' };

export async function updateEngagementBillingFacts(input: {
  engagementId: string;
  patch: BillingFactsPatch;
  actorUserId: string;
  now: Date;
}): Promise<UpdateBillingFactsResult> {
  const [engagement] = await db
    .select()
    .from(serviceEngagements)
    .where(eq(serviceEngagements.id, input.engagementId))
    .limit(1);

  if (!engagement) return { result: 'not_found' };

  const changes: Partial<typeof serviceEngagements.$inferInsert> = {};
  let verification: { id: string; version: string } | undefined;
  const { patch } = input;

  if (patch.salesChannel !== undefined) changes.salesChannel = patch.salesChannel;
  if (patch.servicePeriodEndsAt !== undefined) changes.servicePeriodEndsAt = patch.servicePeriodEndsAt;
  if (patch.resultsAchievedAt !== undefined) changes.resultsAchievedAt = patch.resultsAchievedAt;

  if (patch.resultsVerificationReportId !== undefined) {
    if (patch.resultsVerificationReportId === null) {
      Object.assign(changes, {
        resultsVerificationReportId: null,
        resultsVerificationReportDate: null,
        resultsVerifiedById: null,
        resultsVerifiedAt: null,
      });
    } else {
      const [report] = await db
        .select({ id: creditReports.id, reportDate: creditReports.reportDate, version: reportVersion })
        .from(creditReports)
        .where(and(eq(creditReports.id, patch.resultsVerificationReportId), eq(creditReports.clientId, engagement.clientId)))
        .limit(1);

      if (!report) {
        return { result: 'rejected', error: 'Verification report not found for this client' };
      }
      if (!report.reportDate) {
        return { result: 'rejected', error: 'Verification report has no report date; set it on the report first' };
      }
      verification = report;
      Object.assign(changes, {
        resultsVerificationReportId: report.id,
        resultsVerificationReportDate: report.reportDate,
        resultsVerifiedById: input.actorUserId,
        resultsVerifiedAt: input.now,
      });
    }
  }

  if (Object.keys(changes).length === 0) {
    return { result: 'rejected', error: 'No billing facts to update' };
  }

  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(changes)) {
    const previous = engagement[key as keyof typeof engagement];
    before[key] = previous instanceof Date ? previous.toISOString() : previous;
    after[key] = value instanceof Date ? value.toISOString() : value;
  }

  return db.transaction(async (tx) => {
    if (verification) await lockBillingEvidence(tx, engagement.clientId, [verification]);
    await tx
      .update(serviceEngagements)
      .set({ ...changes, updatedAt: input.now })
      .where(eq(serviceEngagements.id, input.engagementId));

    await recordAdminActivity(tx, {
      actorUserId: input.actorUserId,
      action: 'service_engagement.billing_facts_updated',
      subjectType: 'service_engagement',
      subjectId: input.engagementId,
      metadata: { before, after },
    });
    return { result: 'updated' } as const;
  }).catch(refuseUnreliableEvidence);
}
