import { randomUUID } from 'crypto';
import { reportVersion } from '@/lib/billing-evidence';
import { and, asc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports, deletionCharges, invoiceLineItems, invoicePayments, invoices, paymentAuditLog, tasks } from '@/db/schema';
import type { DeletionChargeStatus } from '@/db/schema';
import { canTransition } from '@/lib/deletion-charge-status';
import { encryptOptionalText, encryptUserText } from '@/lib/db-encryption';
import { loadBaselineRow, loadReportMatchRows } from '@/lib/deletion-detection';
import { classifyDeletion, looksLikeTransfer, scoreCandidate, type MatchRow } from '@/lib/deletion-matching';
import { summarizeInvoice, type InvoiceStatus } from '@/lib/invoice-ledger';
import { bureauName } from '@/lib/item-timeline';
import { isWithinReinsertionWindow } from '@/lib/reinsertion-window';
import { logServerEvent } from '@/lib/server-logger';
import { canonicalBureau, reportCoversBureau, type SpecificBureau } from '@/lib/tradeline-matching';
import { Refused } from '@/lib/refused';

export interface ReinsertionChargeFact {
  id: string;
  bureau: SpecificBureau;
  baseline: MatchRow;
  issuedAt: Date;
}

export interface ReinsertionReportFact {
  id: string;
  bureau: string | null;
  reportDate: Date;
  approved: boolean;
}

export interface ReinsertionFinding {
  chargeId: string;
  classification: 'present' | 'possible_transfer';
  confidence: number;
  candidateId: string | null;
}

/**
 * Which billed charges a report shows back on their bureau. The report must be approved, cover the
 * bureau, and be dated inside the charge's window. Only rows on the charge's own bureau are compared.
 * The item must be `present`, or a likely transfer: any collection under a new collector on that bureau
 * that names the same creditor (or original creditor) or carries a balance within 10%. A weak or
 * unidentifiable match is not a reinsertion. Flags only ever go to staff; nothing reverses here.
 */
export function planReinsertionFindings(input: {
  charges: ReinsertionChargeFact[];
  report: ReinsertionReportFact;
  rows: MatchRow[];
}): ReinsertionFinding[] {
  if (!input.report.approved) return [];
  const findings: ReinsertionFinding[] = [];
  for (const charge of input.charges) {
    if (!reportCoversBureau(input.report.bureau, charge.bureau, input.rows)) continue;
    if (!isWithinReinsertionWindow(charge.issuedAt, input.report.reportDate)) continue;
    const sameBureau = input.rows.filter((row) => canonicalBureau(row.bureau) === charge.bureau);
    const result = classifyDeletion({ baseline: charge.baseline, bureau: charge.bureau, newRows: sameBureau });
    if (result.kind === 'present') {
      findings.push({ chargeId: charge.id, classification: 'present', confidence: result.confidence, candidateId: result.candidateId });
      continue;
    }
    // Every transfer-like row is considered, not just the first one the deletion matcher stops at.
    const transfer = sameBureau.find((row) => {
      if (!looksLikeTransfer(charge.baseline, row)) return false;
      const signals = scoreCandidate(charge.baseline, row);
      return signals.creditor === 'agree' || signals.balanceWithin10Percent === true;
    });
    if (transfer) findings.push({ chargeId: charge.id, classification: 'possible_transfer', confidence: 50, candidateId: transfer.id });
  }
  return findings;
}

/** Charge ids to flag (see planReinsertionFindings). */
export function planReinsertionFlags(input: { charges: ReinsertionChargeFact[]; report: ReinsertionReportFact; rows: MatchRow[] }): string[] {
  return planReinsertionFindings(input).map((finding) => finding.chargeId);
}

function utcDay(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

const SPECIFIC: readonly string[] = ['transunion', 'experian', 'equifax'];

function reportApproved(report: { parseStatus: string | null; parserReviewStatus: string | null } | null | undefined): boolean {
  return report?.parseStatus === 'completed' && report.parserReviewStatus === 'approved';
}

function parseDetails(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Checks an approved report against all of the client's invoiced, unflagged charges (whatever the state
 * of the engagement that billed them) and flags those the report shows back. Idempotent: a flagged charge is not re-flagged, and a flag staff dismissed for
 * this same report is not raised again.
 */
export async function runReinsertionCheck(input: { reportId: string; now: Date; claimedAt?: Date }): Promise<{ flagged: number }> {
  const [report] = await db
    .select({
      id: creditReports.id,
      version: reportVersion,
      clientId: creditReports.clientId,
      bureau: creditReports.bureau,
      parseStatus: creditReports.parseStatus,
      parserReviewStatus: creditReports.parserReviewStatus,
      reportDate: creditReports.reportDate,
    })
    .from(creditReports)
    .where(eq(creditReports.id, input.reportId))
    .limit(1);
  if (!report || !reportApproved(report) || !report.reportDate) return { flagged: 0 };
  const reportDate = report.reportDate;

  const charges = await db
    .select({
      id: deletionCharges.id,
      bureau: deletionCharges.bureau,
      baselineReportId: deletionCharges.baselineReportId,
      negativeItemId: deletionCharges.negativeItemId,
      invoiceId: invoices.id,
      issuedAt: invoices.issuedAt,
    })
    .from(deletionCharges)
    .innerJoin(invoiceLineItems, eq(invoiceLineItems.id, deletionCharges.invoiceLineItemId))
    .innerJoin(invoices, eq(invoices.id, invoiceLineItems.invoiceId))
    .where(and(
      eq(deletionCharges.clientId, report.clientId),
      eq(deletionCharges.status, 'invoiced'),
      isNull(deletionCharges.reinsertionFlaggedAt),
    ))
    .orderBy(asc(deletionCharges.id));
  if (charges.length === 0) return { flagged: 0 };

  const dismissed = new Set((await db
    .select({ details: paymentAuditLog.details })
    .from(paymentAuditLog)
    .where(and(eq(paymentAuditLog.clientId, report.clientId), eq(paymentAuditLog.action, 'deletion_charge_reinsertion_dismissed'))))
    .map((row) => parseDetails(row.details))
    .filter((details): details is Record<string, unknown> => details !== null && details.reinsertion_report_id === report.id)
    .map((details) => String(details.deletion_charge_id)));

  const facts: ReinsertionChargeFact[] = [];
  const invoiceOf = new Map<string, string>();
  for (const charge of charges) {
    if (dismissed.has(charge.id) || !charge.issuedAt || !SPECIFIC.includes(charge.bureau)) continue;
    // The report a charge was billed from proves absence, so it can never show a reinsertion.
    if (!charge.baselineReportId || !charge.negativeItemId || charge.baselineReportId === report.id) continue;
    const baseline = await loadBaselineRow({ baselineReportId: charge.baselineReportId, negativeItemId: charge.negativeItemId, bureau: charge.bureau });
    if (!baseline) {
      logServerEvent({ level: 'warn', event: 'reinsertion_check.baseline_row_not_found', resourceType: 'deletion_charge', resourceId: charge.id });
      continue;
    }
    facts.push({ id: charge.id, bureau: charge.bureau, baseline, issuedAt: charge.issuedAt });
    invoiceOf.set(charge.id, charge.invoiceId);
  }
  if (facts.length === 0) return { flagged: 0 };

  const findings = planReinsertionFindings({
    charges: facts,
    report: { id: report.id, bureau: report.bureau, reportDate, approved: true },
    rows: await loadReportMatchRows(report.id),
  });
  if (findings.length === 0) return { flagged: 0 };

  return db.transaction(async (tx) => {
    // Lock order: report row, then charge rows. A report un-approved meanwhile flags nothing.
    const [locked] = await tx
      .select({ version: reportVersion, parseStatus: creditReports.parseStatus, parserReviewStatus: creditReports.parserReviewStatus, parseStartedAt: creditReports.parseStartedAt })
      .from(creditReports)
      .where(eq(creditReports.id, report.id))
      .for('update')
      .limit(1);
    if (!reportApproved(locked) || locked?.version !== report.version || (input.claimedAt && locked?.parseStartedAt?.getTime() !== input.claimedAt.getTime())) return { flagged: 0 };

    await tx
      .select({ id: deletionCharges.id })
      .from(deletionCharges)
      .where(inArray(deletionCharges.id, findings.map((finding) => finding.chargeId)))
      .orderBy(asc(deletionCharges.id))
      .for('update');

    let flagged = 0;
    for (const finding of findings) {
      const updated = await tx
        .update(deletionCharges)
        .set({ reinsertionFlaggedAt: input.now, reinsertionReportId: report.id, updatedAt: input.now })
        .where(and(eq(deletionCharges.id, finding.chargeId), eq(deletionCharges.status, 'invoiced'), isNull(deletionCharges.reinsertionFlaggedAt)))
        .returning({ id: deletionCharges.id });
      if (updated.length !== 1) continue;
      flagged += 1;
      await tx.insert(paymentAuditLog).values({
        id: randomUUID(),
        clientId: report.clientId,
        invoiceId: invoiceOf.get(finding.chargeId) ?? null,
        action: 'deletion_charge_reinsertion_flagged',
        details: JSON.stringify({
          deletion_charge_id: finding.chargeId,
          reinsertion_report_id: report.id,
          report_date: reportDate.toISOString(),
          classification: finding.classification,
          confidence: finding.confidence,
          candidate_account_id: finding.candidateId,
        }),
        performedById: null,
        ipAddress: null,
        createdAt: input.now,
      });
    }
    return { flagged };
  });
}

type ResolveCode =
  | 'CHARGE_NOT_FOUND' | 'NOT_FLAGGED' | 'INVOICE_UNPAID_VOID_FIRST' | 'REFUND_NOT_FOUND' | 'NOT_REVERSED'
  | 'REFUND_INSUFFICIENT' | 'REFUND_NOT_ELIGIBLE';

export type ResolveReinsertionResult =
  | { result: 'updated'; status: DeletionChargeStatus }
  | { result: 'rejected'; status: 400 | 404 | 409; code: ResolveCode; error: string; invoiceId?: string };

type ResolveRefusal = Extract<ResolveReinsertionResult, { result: 'rejected' }>;

const refuse = (status: ResolveRefusal['status'], code: ResolveCode, error: string, invoiceId?: string): never => {
  throw new Refused(invoiceId ? { result: 'rejected', status, code, error, invoiceId } : { result: 'rejected', status, code, error });
};

/** A flag staff can still act on: set, and on a charge that is billed or billable. */
function hasOpenFlag(charge: { status: DeletionChargeStatus; reinsertionFlaggedAt: Date | null }): boolean {
  return charge.reinsertionFlaggedAt !== null && (charge.status === 'invoiced' || charge.status === 'verified');
}

/**
 * Staff resolution of a reinsertion flag.
 * - dismiss: clears the flag; the charge stays billed, or billable again if its invoice was voided.
 * - confirm: an unpaid invoice must be voided first (the void returns the charge to `verified`, still
 *   flagged); a flagged `verified` charge is then rejected as `reinserted`. An invoice with less paid
 *   than the charge counts as unpaid. Otherwise the charge is reversed, leaving an open reinsertion
 *   credit of its full amount. Either way a staff task is created.
 * - settle_by_refund: settles a reversed charge's open credit with a recorded refund instead. The refund
 *   must be on a live invoice, made on or after the reversal, and large enough for this credit plus
 *   every credit it already settles.
 * Lock order: report row, then invoice, then refund row, then charge.
 */
export async function resolveReinsertion(input: {
  chargeId: string;
  clientId: string;
  action: 'confirm' | 'dismiss' | 'settle_by_refund';
  refundPaymentId?: string;
  reason?: string;
  actorUserId: string;
  ipAddress: string | null;
  now: Date;
}): Promise<ResolveReinsertionResult> {
  const notFound = () => refuse(404, 'CHARGE_NOT_FOUND', 'Deletion charge not found');
  const notFlagged = () => refuse(409, 'NOT_FLAGGED', 'This charge has no open reinsertion flag');
  const reason = input.reason?.trim() || null;

  try {
    return await db.transaction(async (tx) => {
      const [peek] = await tx
        .select({ clientId: deletionCharges.clientId, invoiceLineItemId: deletionCharges.invoiceLineItemId, reinsertionReportId: deletionCharges.reinsertionReportId })
        .from(deletionCharges)
        .where(eq(deletionCharges.id, input.chargeId))
        .limit(1);
      if (!peek || peek.clientId !== input.clientId) return notFound();

      if (peek.reinsertionReportId) {
        await tx.select({ id: creditReports.id }).from(creditReports).where(eq(creditReports.id, peek.reinsertionReportId)).for('update').limit(1);
      }

      let invoiceId: string | null = null;
      let refundInvoiceId: string | null = null;
      if (input.action === 'settle_by_refund') {
        if (!input.refundPaymentId) return refuse(400, 'REFUND_NOT_FOUND', 'Choose the recorded refund that settles this credit');
        const [refund] = await tx
          .select({ id: invoicePayments.id, invoiceId: invoicePayments.invoiceId })
          .from(invoicePayments)
          .where(and(eq(invoicePayments.id, input.refundPaymentId), eq(invoicePayments.kind, 'refund'), eq(invoicePayments.clientId, input.clientId)))
          .limit(1);
        if (!refund) return refuse(400, 'REFUND_NOT_FOUND', 'Refund not found for this client');
        invoiceId = refund.invoiceId;
        refundInvoiceId = refund.invoiceId;
      } else if (peek.invoiceLineItemId) {
        const [line] = await tx
          .select({ invoiceId: invoiceLineItems.invoiceId })
          .from(invoiceLineItems)
          .where(eq(invoiceLineItems.id, peek.invoiceLineItemId))
          .limit(1);
        invoiceId = line?.invoiceId ?? null;
      }

      const [invoice] = invoiceId
        ? await tx
          .select({ id: invoices.id, status: invoices.status, amount: invoices.amount })
          .from(invoices)
          .where(eq(invoices.id, invoiceId))
          .for('update')
          .limit(1)
        : [];

      // The refund row is locked after its invoice and before the charge, so two settlements cannot share it.
      const [lockedRefund] = input.action === 'settle_by_refund'
        ? await tx
          .select({ id: invoicePayments.id, amountCents: invoicePayments.amountCents, receivedAt: invoicePayments.receivedAt })
          .from(invoicePayments)
          .where(eq(invoicePayments.id, input.refundPaymentId!))
          .for('update')
          .limit(1)
        : [];

      const [charge] = await tx
        .select({
          id: deletionCharges.id,
          clientId: deletionCharges.clientId,
          status: deletionCharges.status,
          invoiceLineItemId: deletionCharges.invoiceLineItemId,
          creditLineItemId: deletionCharges.creditLineItemId,
          refundPaymentId: deletionCharges.refundPaymentId,
          reinsertionFlaggedAt: deletionCharges.reinsertionFlaggedAt,
          reinsertionReportId: deletionCharges.reinsertionReportId,
          reversedAt: deletionCharges.reversedAt,
          bureau: deletionCharges.bureau,
          amountCents: deletionCharges.amountCents,
        })
        .from(deletionCharges)
        .where(eq(deletionCharges.id, input.chargeId))
        .for('update')
        .limit(1);
      if (!charge || charge.clientId !== input.clientId) return notFound();

      const audit = (action: string, details: Record<string, unknown>, auditInvoiceId: string | null) => tx.insert(paymentAuditLog).values({
        id: randomUUID(),
        clientId: charge.clientId,
        invoiceId: auditInvoiceId,
        action,
        details: JSON.stringify({ deletion_charge_id: charge.id, ...details }),
        performedById: input.actorUserId,
        ipAddress: input.ipAddress,
        createdAt: input.now,
      });
      const mustUpdate = (rows: unknown[]) => {
        // Every row is locked above, so a miss means the charge changed under us: roll back.
        if (rows.length !== 1) throw new Error(`Reinsertion could not update deletion charge ${charge.id}`);
      };
      // A charge on an invoice must still be bound to the invoice locked above.
      const boundInvoiceId = charge.invoiceLineItemId && charge.invoiceLineItemId === peek.invoiceLineItemId ? invoice?.id ?? null : null;
      if (charge.invoiceLineItemId && !boundInvoiceId && input.action !== 'settle_by_refund') {
        throw new Error(`Deletion charge ${charge.id} moved to another invoice line during reinsertion review`);
      }

      if (input.action === 'dismiss') {
        if (!hasOpenFlag(charge)) return notFlagged();
        mustUpdate(await tx
          .update(deletionCharges)
          .set({ reinsertionFlaggedAt: null, reinsertionReportId: null, updatedAt: input.now })
          .where(and(eq(deletionCharges.id, charge.id), eq(deletionCharges.status, charge.status), isNotNull(deletionCharges.reinsertionFlaggedAt)))
          .returning({ id: deletionCharges.id }));
        await audit('deletion_charge_reinsertion_dismissed', { reinsertion_report_id: charge.reinsertionReportId, status: charge.status, reason }, boundInvoiceId);
        return { result: 'updated' as const, status: charge.status };
      }

      if (input.action === 'settle_by_refund') {
        if (charge.status !== 'reversed' || charge.creditLineItemId !== null || charge.refundPaymentId !== null) {
          return refuse(409, 'NOT_REVERSED', 'Only a reversed charge with an open credit can be settled by refund');
        }
        if (!lockedRefund || !invoice || invoice.status === 'void') {
          return refuse(409, 'REFUND_NOT_ELIGIBLE', 'This refund belongs to a voided invoice and cannot settle a credit');
        }
        // A refund paid out before the reversal was for something else.
        if (!charge.reversedAt || utcDay(lockedRefund.receivedAt) < utcDay(charge.reversedAt)) {
          return refuse(409, 'REFUND_NOT_ELIGIBLE', 'The refund was made before this charge was reversed');
        }
        const alreadySettled = await tx
          .select({ amountCents: deletionCharges.amountCents })
          .from(deletionCharges)
          .where(eq(deletionCharges.refundPaymentId, lockedRefund.id));
        const usedCents = alreadySettled.reduce((sum, row) => sum + row.amountCents, 0);
        if (lockedRefund.amountCents < charge.amountCents + usedCents) {
          return refuse(409, 'REFUND_INSUFFICIENT', 'This refund does not cover the credit, given the credits it already settles');
        }
        mustUpdate(await tx
          .update(deletionCharges)
          .set({ refundPaymentId: input.refundPaymentId!, updatedAt: input.now })
          .where(and(
            eq(deletionCharges.id, charge.id),
            eq(deletionCharges.status, 'reversed'),
            isNull(deletionCharges.creditLineItemId),
            isNull(deletionCharges.refundPaymentId),
          ))
          .returning({ id: deletionCharges.id }));
        await audit('reinsertion_credit_settled_by_refund', { refund_payment_id: input.refundPaymentId, amount_cents: charge.amountCents, reason }, refundInvoiceId);
        return { result: 'updated' as const, status: charge.status };
      }

      // confirm
      if (!hasOpenFlag(charge)) return notFlagged();
      let next: DeletionChargeStatus;
      if (charge.status === 'verified') {
        // Still on a draft: void it first, like an unpaid issued invoice.
        if (charge.invoiceLineItemId) {
          return refuse(409, 'INVOICE_UNPAID_VOID_FIRST', 'Void the unpaid invoice that bills this charge, then confirm the reinsertion', boundInvoiceId ?? undefined);
        }
        if (!canTransition('verified', 'rejected')) return notFlagged();
        mustUpdate(await tx
          .update(deletionCharges)
          .set({ status: 'rejected', rejectedById: input.actorUserId, rejectionReason: encryptOptionalText('reinserted'), updatedAt: input.now })
          .where(and(eq(deletionCharges.id, charge.id), eq(deletionCharges.status, 'verified'), isNull(deletionCharges.invoiceLineItemId), isNotNull(deletionCharges.reinsertionFlaggedAt)))
          .returning({ id: deletionCharges.id }));
        await audit('deletion_charge_rejected', { from: 'verified', to: 'rejected', reason: 'reinserted', reinsertion_report_id: charge.reinsertionReportId, note: reason }, null);
        next = 'rejected';
      } else {
        if (!invoice || !boundInvoiceId) throw new Error(`Invoiced deletion charge ${charge.id} has no invoice`);
        const entries = await tx
          .select({ kind: invoicePayments.kind, amountCents: invoicePayments.amountCents, receivedAt: invoicePayments.receivedAt })
          .from(invoicePayments)
          .where(eq(invoicePayments.invoiceId, invoice.id));
        const summary = summarizeInvoice({ amountCents: invoice.amount, status: (invoice.status ?? 'draft') as InvoiceStatus }, entries);
        // Credits already owed back for other reversed charges on this invoice use up part of what was paid.
        const owed = await tx
          .select({ amountCents: deletionCharges.amountCents })
          .from(deletionCharges)
          .innerJoin(invoiceLineItems, eq(invoiceLineItems.id, deletionCharges.invoiceLineItemId))
          .where(and(eq(invoiceLineItems.invoiceId, invoice.id), eq(deletionCharges.status, 'reversed'), isNull(deletionCharges.refundPaymentId)));
        const availableCents = summary.netPaidCents - owed.reduce((sum, row) => sum + row.amountCents, 0);
        // Less left than this charge: refund what was paid, void and reissue without the charge, so the
        // issued invoice stays immutable and the client is never credited more than they paid for it.
        if (availableCents < charge.amountCents) {
          return refuse(409, 'INVOICE_UNPAID_VOID_FIRST', 'Refund any payment and void the invoice that bills this charge, then confirm the reinsertion', invoice.id);
        }
        if (!canTransition('invoiced', 'reversed')) return notFlagged();
        mustUpdate(await tx
          .update(deletionCharges)
          .set({ status: 'reversed', reversedAt: input.now, reversedById: input.actorUserId, reversalReason: encryptUserText(reason ?? 'reinserted'), updatedAt: input.now })
          .where(and(eq(deletionCharges.id, charge.id), eq(deletionCharges.status, 'invoiced'), eq(deletionCharges.invoiceLineItemId, charge.invoiceLineItemId!)))
          .returning({ id: deletionCharges.id }));
        await audit('deletion_charge_reversed', {
          from: 'invoiced', to: 'reversed', reinsertion_report_id: charge.reinsertionReportId, net_paid_cents: summary.netPaidCents, available_cents: availableCents,
          credit_cents: charge.amountCents,
        }, invoice.id);
        next = 'reversed';
      }

      await tx.insert(tasks).values({
        id: randomUUID(),
        clientId: charge.clientId,
        assigneeId: null,
        createdById: input.actorUserId,
        title: `Re-dispute reinserted item (${bureauName(charge.bureau)})`,
        // The tasks table has no related-entity column, so the charge id (not a creditor name) is the reference.
        description: `This item was billed as deleted and reappeared on ${bureauName(charge.bureau)}. Dispute it again. Deletion charge: ${input.chargeId}.`,
        status: 'todo',
        priority: 'high',
        dueDate: null,
        visibleToClient: false,
        isBlocking: false,
        createdAt: input.now,
        updatedAt: input.now,
      });
      return { result: 'updated' as const, status: next };
    });
  } catch (error) {
    if (error instanceof Refused) return error.refusal;
    throw error;
  }
}
