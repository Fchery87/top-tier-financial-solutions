import { randomUUID } from 'crypto';
import { and, asc, desc, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { bankAuthorizations, invoices, paymentAttempts, paymentAuditLog } from '@/db/schema';
import { CLIENT_ARCHIVED_CODE, CLIENT_ARCHIVED_MESSAGE, isClientArchived } from '@/lib/client-workspace/client-active';
import { loadPayableFacts, lockEngagementBillingFacts } from '@/lib/billing-facts';
import { decideInvoicePayable, type PayableDecision, type PayableFacts, type SalesChannel } from '@/lib/billing-readiness';
import { summarizeInvoice, type InvoiceStatus } from '@/lib/invoice-ledger';
import { achProcessor } from '@/lib/payments/ach-processor';
import { getPaymentsConfig, type PaymentsConfig } from '@/lib/payments/config';
import { decideCollection, type CollectionDecision, type CollectionRefusalCode, type PaymentMethodKind } from '@/lib/payments/decide-collection';
import { loadLedgerEntries } from '@/lib/payments/invoice-balance';
import { uniqueViolationConstraint } from '@/lib/unique-violation';

type Executor = Pick<typeof db, 'select'>;

export type CollectRefusal = { result: 'refused'; code: CollectionRefusalCode | typeof CLIENT_ARCHIVED_CODE | 'NOT_FOUND' | 'INVOICE_CHANGED' | 'AMOUNT_CHANGED'; reason: string };
export type CollectResult =
  | { result: 'created'; attemptId: string; method: PaymentMethodKind; amountCents: number; status: 'pending'; holdUntil: Date }
  | CollectRefusal;
export type PreviewResult = { result: 'ok'; amountCents: number; holdUntil: Date } | CollectRefusal;

type InvoiceRow = {
  id: string;
  clientId: string;
  serviceEngagementId: string | null;
  status: string | null;
  amount: number;
  issuedAt: Date | null;
  invoiceNumber: string;
};

/** True when the locked invoice differs from the row the compliance facts were loaded for. */
export function invoiceChangedSinceRead(first: InvoiceRow, locked: InvoiceRow): boolean {
  const time = (d: Date | null) => (d ? d.getTime() : null);
  return (
    first.serviceEngagementId !== locked.serviceEngagementId ||
    first.status !== locked.status ||
    first.amount !== locked.amount ||
    time(first.issuedAt) !== time(locked.issuedAt)
  );
}

/** The action written when the advance-notice email for an invoice is sent (see issueRoundInvoice). */
export const INVOICE_NOTICE_SENT = 'invoice_notice_sent';

/** The stored notice date at 00:00 UTC, or null when the row is missing or its date cannot be read. */
export function noticeEarliestFrom(details: string | null | undefined): Date | null {
  if (!details) return null;
  try {
    const parsed: unknown = JSON.parse(details);
    const date = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).earliest_collection_date : null;
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const at = new Date(`${date}T00:00:00.000Z`);
    return Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== date ? null : at;
  } catch {
    return null;
  }
}

const NOT_FOUND: CollectRefusal = { result: 'refused', code: 'NOT_FOUND', reason: 'Invoice not found' };

async function loadFacts(invoice: InvoiceRow, now: Date): Promise<{ payable: PayableDecision; salesChannel: SalesChannel | null; payableFacts: PayableFacts | null }> {
  let payable: PayableDecision = { payable: false, blockers: [{ kind: 'no_services_rendered' }] };
  let salesChannel: SalesChannel | null = null;
  let payableFacts: PayableFacts | null = null;
  if (invoice.serviceEngagementId) {
    const loaded = await loadPayableFacts(invoice.serviceEngagementId, now, invoice.id);
    if (loaded) {
      payable = decideInvoicePayable(loaded.facts);
      salesChannel = loaded.facts.engagement.salesChannel;
      payableFacts = loaded.facts;
    }
  }
  return { payable, salesChannel, payableFacts };
}

/** Reads everything decideCollection needs, from `executor` (the live db, or a transaction holding the invoice lock). */
async function evaluate(
  executor: Executor,
  args: { invoice: InvoiceRow; method: PaymentMethodKind; now: Date; config: PaymentsConfig; payable: PayableDecision; salesChannel: SalesChannel | null },
): Promise<{ decision: CollectionDecision; authorizationId: string | null }> {
  const { invoice } = args;
  const entries = await loadLedgerEntries(executor, invoice.id);
  const attempts = await executor
    .select({
      status: paymentAttempts.status,
      returnCode: paymentAttempts.returnCode,
      initiatedAt: paymentAttempts.initiatedAt,
      returnedAt: paymentAttempts.returnedAt,
      authorizationId: paymentAttempts.authorizationId, // Task 1 fix round: never-retry is scoped to its authorization
    })
    .from(paymentAttempts)
    .where(eq(paymentAttempts.invoiceId, invoice.id))
    .orderBy(asc(paymentAttempts.initiatedAt));
  const [authorization] = invoice.serviceEngagementId
    ? await executor
        .select({ id: bankAuthorizations.id, engagementId: bankAuthorizations.serviceEngagementId, status: bankAuthorizations.status })
        .from(bankAuthorizations)
        .where(and(
          eq(bankAuthorizations.clientId, invoice.clientId),
          eq(bankAuthorizations.serviceEngagementId, invoice.serviceEngagementId),
          eq(bankAuthorizations.status, 'active'),
        ))
        .limit(1)
    : [];
  // The latest recorded advance notice; without one the invoice cannot be collected.
  const [notice] = await executor
    .select({ details: paymentAuditLog.details })
    .from(paymentAuditLog)
    .where(and(eq(paymentAuditLog.invoiceId, invoice.id), eq(paymentAuditLog.action, INVOICE_NOTICE_SENT)))
    .orderBy(desc(paymentAuditLog.createdAt))
    .limit(1);

  const status = (invoice.status ?? 'draft') as InvoiceStatus;
  const summary = summarizeInvoice({ amountCents: invoice.amount, status }, entries);

  const decision = decideCollection({
    now: args.now,
    method: args.method,
    paymentsEnabled: args.config.enabled && args.config.payeeName.length > 0,
    achAvailable: achProcessor.configured,
    holdDays: args.config.holdDays,
    invoice: { status, issuedAt: invoice.issuedAt, engagementId: invoice.serviceEngagementId },
    noticeEarliest: noticeEarliestFrom(notice?.details),
    balanceCents: summary.balanceCents,
    payable: args.payable,
    salesChannel: args.salesChannel,
    authorization: authorization ?? null,
    attempts,
  });
  return { decision, authorizationId: authorization?.id ?? null };
}

const invoiceColumns = {
  id: invoices.id,
  clientId: invoices.clientId,
  serviceEngagementId: invoices.serviceEngagementId,
  status: invoices.status,
  amount: invoices.amount,
  issuedAt: invoices.issuedAt,
  invoiceNumber: invoices.invoiceNumber,
};

/**
 * The same decision as collectInvoice. It opens no transaction and inserts no attempt or audit row.
 * (The compliance-gate sync inside loadPayableFacts is an idempotent upsert.) The staff panel uses it to disable Collect and say why. */
export async function previewCollection(input: { invoiceId: string; clientId: string; method: PaymentMethodKind; now: Date }): Promise<PreviewResult> {
  const [invoice] = await db
    .select(invoiceColumns)
    .from(invoices)
    .where(and(eq(invoices.id, input.invoiceId), eq(invoices.clientId, input.clientId)))
    .limit(1);
  if (!invoice) return NOT_FOUND;
  if (await isClientArchived(invoice.clientId)) return { result: 'refused', code: CLIENT_ARCHIVED_CODE, reason: CLIENT_ARCHIVED_MESSAGE };

  const config = await getPaymentsConfig();
  const facts = await loadFacts(invoice, input.now);
  const { decision } = await evaluate(db, { invoice, method: input.method, now: input.now, config, ...facts });
  if (!decision.ok) return { result: 'refused', code: decision.code, reason: decision.reason };
  return { result: 'ok', amountCents: decision.amountCents, holdUntil: decision.holdUntil };
}

export async function collectInvoice(input: {
  invoiceId: string;
  clientId: string;
  method: PaymentMethodKind;
  /** The amount the staff member saw and confirmed. Collection refuses AMOUNT_CHANGED when it differs from the live balance. */
  expectedAmountCents: number;
  actorUserId: string;
  ipAddress: string | null;
  now: Date;
}): Promise<CollectResult> {
  const [found] = await db
    .select(invoiceColumns)
    .from(invoices)
    .where(and(eq(invoices.id, input.invoiceId), eq(invoices.clientId, input.clientId)))
    .limit(1);
  if (!found) return NOT_FOUND;
  if (await isClientArchived(found.clientId)) return { result: 'refused', code: CLIENT_ARCHIVED_CODE, reason: CLIENT_ARCHIVED_MESSAGE };

  const config = await getPaymentsConfig();
  const facts = await loadFacts(found, input.now);

  try {
    return await db.transaction(async (tx): Promise<CollectResult> => {
      // Lock the invoice so two clicks serialise; the partial unique index is the backstop if they do not.
      const [locked] = await tx.select(invoiceColumns).from(invoices).where(and(eq(invoices.id, found.id), eq(invoices.clientId, input.clientId))).limit(1).for('update');
      if (!locked) return NOT_FOUND;

      const changed = invoiceChangedSinceRead(found, locked);
      let { payable, salesChannel } = facts;
      if (!changed && locked.serviceEngagementId && facts.payableFacts) {
        // Lock order: invoice, then engagement (shared). A client cancellation that committed after the facts were read
        // before this transaction is seen here, and one still in flight waits until this collection commits.
        const engagement = await lockEngagementBillingFacts(tx, locked.serviceEngagementId);
        payable = engagement
          ? decideInvoicePayable({ ...facts.payableFacts, engagement })
          : { payable: false, blockers: [{ kind: 'no_services_rendered' }] };
        salesChannel = engagement?.salesChannel ?? null;
      }
      const { decision, authorizationId } = changed
        ? { decision: null, authorizationId: null }
        : await evaluate(tx, { invoice: locked, method: input.method, now: input.now, config, payable, salesChannel });
      const amountChanged = !!decision && decision.ok && decision.amountCents !== input.expectedAmountCents;

      if (!decision || !decision.ok || !authorizationId || amountChanged) {
        const { code, reason }: { code: CollectRefusal['code']; reason: string } = !decision
          ? { code: 'INVOICE_CHANGED', reason: 'The invoice changed while this was being prepared. Reload and try again' }
          : !decision.ok
            ? { code: decision.code, reason: decision.reason }
            : !authorizationId
              ? { code: 'NO_AUTHORIZATION', reason: 'The client has no active bank authorization for this engagement' }
              : { code: 'AMOUNT_CHANGED', reason: 'The amount changed since you opened this page. Reload and confirm again' };
        await tx.insert(paymentAuditLog).values({
          id: randomUUID(),
          clientId: locked.clientId,
          invoiceId: locked.id,
          action: 'payment_collection_refused',
          details: JSON.stringify({ code, method: input.method }),
          performedById: input.actorUserId,
          ipAddress: input.ipAddress,
          createdAt: input.now,
        });
        return { result: 'refused', code, reason };
      }

      if (input.method === 'ach' && !achProcessor.configured) {
        throw new Error('ACH submission is implemented in Phase 2b');
      }

      const attemptId = randomUUID();
      await tx.insert(paymentAttempts).values({
        id: attemptId,
        invoiceId: locked.id,
        clientId: locked.clientId,
        authorizationId,
        method: input.method,
        amountCents: decision.amountCents,
        status: 'pending',
        attemptNumber: decision.attemptNumber,
        noticeSentAt: decision.noticeSentAt,
        holdUntil: decision.holdUntil,
        initiatedById: input.actorUserId,
        initiatedAt: input.now,
        createdAt: input.now,
        updatedAt: input.now,
      });
      await tx.insert(paymentAuditLog).values({
        id: randomUUID(),
        clientId: locked.clientId,
        invoiceId: locked.id,
        action: 'payment_attempt_created',
        details: JSON.stringify({ attempt_id: attemptId, method: input.method, amount_cents: decision.amountCents, attempt_number: decision.attemptNumber, authorization_id: authorizationId }),
        performedById: input.actorUserId,
        ipAddress: input.ipAddress,
        createdAt: input.now,
      });

      return { result: 'created', attemptId, method: input.method, amountCents: decision.amountCents, status: 'pending', holdUntil: decision.holdUntil };
    });
  } catch (error) {
    if (uniqueViolationConstraint(error) === 'payment_attempts_one_in_flight') {
      return { result: 'refused', code: 'ATTEMPT_IN_FLIGHT', reason: 'Another collection attempt for this invoice is still in progress' };
    }
    throw error;
  }
}
