import { getPaymentsConfig } from '@/lib/payments/config';
import { holdExpiresAt } from '@/lib/payments/hold';
import {
  encryptInvoiceLineDescription,
  encryptOptionalText,
  readableCharge,
  readableInvoiceLineDescription,
  UNREADABLE_INVOICE_LINE_TEXT,
} from '@/lib/db-encryption';
import { randomUUID } from 'crypto';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne } from 'drizzle-orm';
import { db } from '@/db/client';
import { deletionCharges, invoiceLineItems, invoicePayments, invoices, paymentAuditLog, serviceEngagements } from '@/db/schema';
import type { DeletionChargeStatus, InvoiceLineKind } from '@/db/schema';
import { decideInvoicePayable, type Blocker } from '@/lib/billing-readiness';
import { loadPayableFacts, lockEngagementBillingFacts } from '@/lib/billing-facts';
import { canTransition } from '@/lib/deletion-charge-status';
import { triggerAutomation } from '@/lib/email-service';
import { generateInvoiceNumber, INVOICE_NUMBER_ATTEMPTS } from '@/lib/invoice-number';
import { composeRoundLines, isBillableInRound, isBillableLate, isLateRemovalsInvoice, nextLateRemovalsNumber } from '@/lib/round-invoice';
import { loadIssuedRounds, loadLiveInvoicedRounds } from '@/lib/round-invoice-rounds';
import { CLIENT_ARCHIVED_CODE, CLIENT_ARCHIVED_MESSAGE, isClientArchived } from '@/lib/client-workspace/client-active';
import { logServerEvent } from '@/lib/server-logger';
import { uniqueViolationConstraint } from '@/lib/unique-violation';
import { Refused } from '@/lib/refused';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Actor = { actorUserId: string | null; ipAddress: string | null };

export type CreateRoundDraftResult =
  | { result: 'created'; invoiceId: string; totalCents: number }
  | { result: 'rejected'; status: 404 | 409; code: 'ENGAGEMENT_NOT_FOUND' | 'NOTHING_TO_BILL' | 'ROUND_ALREADY_INVOICED' | 'LATE_INVOICE_DRAFT_EXISTS' | typeof CLIENT_ARCHIVED_CODE; error: string };

export type IssueRoundInvoiceResult =
  | { result: 'issued' }
  | { result: 'rejected'; status: 404 | 409; code: 'NOT_FOUND' | 'NOT_DRAFT' | 'INVOICE_NOT_PAYABLE' | 'TOTAL_MISMATCH' | 'REINSERTION_FLAGGED' | 'CREDIT_NOT_OPEN' | 'INVOICE_LINE_UNREADABLE' | typeof CLIENT_ARCHIVED_CODE; error: string; blockers?: Blocker[] };

type DraftRefusal = Extract<CreateRoundDraftResult, { result: 'rejected' }>;
type IssueRefusal = Extract<IssueRoundInvoiceResult, { result: 'rejected' }>;

/** Thrown inside a transaction to roll it back and hand a typed refusal to the caller. */
const ROUND_ALREADY_INVOICED: DraftRefusal = {
  result: 'rejected',
  status: 409,
  code: 'ROUND_ALREADY_INVOICED',
  error: 'This round already has an invoice. Void it before billing the round again',
};

const LATE_INVOICE_DRAFT_EXISTS: DraftRefusal = {
  result: 'rejected',
  status: 409,
  code: 'LATE_INVOICE_DRAFT_EXISTS',
  error: 'A late-removals draft already exists for this engagement. Issue or void it before creating another',
};

/** Deletions before credits (enum declaration order), then a stable order within each kind. Description sorting runs in JS after decrypting. */
const LINE_ORDER = [asc(invoiceLineItems.kind), asc(invoiceLineItems.createdAt), asc(invoiceLineItems.id)] as const;
const LINE_KIND_ORDER: Record<InvoiceLineKind, number> = {
  deletion: 0,
  credit_audit: 1,
  reinsertion_credit: 2,
  legacy: 3,
};

const sumCents = (rows: Array<{ amountCents: number }>) => rows.reduce((sum, row) => sum + row.amountCents, 0);

type DraftMode = { kind: 'round'; round: number } | { kind: 'late_removals' };

/**
 * Shared transaction body for both normal round drafts and late-removals drafts: locks the engagement,
 * verifies no conflicting draft/live invoice exists, locks qualifying verified charges at their frozen
 * prices, applies open reinsertion credits while the total stays above zero, binds lines, checks the sum,
 * and writes the audit log entry.
 */
async function draftRoundOrLateInvoice(input: {
  clientId: string;
  engagementId: string;
  mode: DraftMode;
  actorUserId: string;
  ipAddress: string | null;
  now: Date;
}): Promise<CreateRoundDraftResult> {
  if (await isClientArchived(input.clientId)) {
    return { result: 'rejected', status: 409, code: CLIENT_ARCHIVED_CODE, error: CLIENT_ARCHIVED_MESSAGE };
  }
  const isLate = input.mode.kind === 'late_removals';
  for (let attempt = 0; attempt < INVOICE_NUMBER_ATTEMPTS; attempt += 1) {
    const invoiceNumber = generateInvoiceNumber(input.now);
    try {
      return await db.transaction(async (tx) => {
        // Serialises drafts for one engagement, so the live-invoice check and the charge reads below are stable.
        const [engagement] = await tx
          .select({ id: serviceEngagements.id })
          .from(serviceEngagements)
          .where(and(eq(serviceEngagements.id, input.engagementId), eq(serviceEngagements.clientId, input.clientId)))
          .limit(1)
          .for('update');
        if (!engagement) {
          throw new Refused<DraftRefusal>({ result: 'rejected', status: 404, code: 'ENGAGEMENT_NOT_FOUND', error: 'Service engagement not found for client' });
        }

        let disputeRound: number;
        let roundPredicate: ReturnType<typeof lte> | ReturnType<typeof gt>;
        let chargeFilter: (charge: {
          disputeRound: number;
          status: DeletionChargeStatus;
          invoiceLineItemId: string | null;
          reinsertionFlaggedAt: Date | null;
        }) => boolean;

        if (input.mode.kind === 'round') {
          const round = input.mode.round;
          const liveInvoicedRounds = await loadLiveInvoicedRounds(tx, input.engagementId);
          if (liveInvoicedRounds.has(round)) throw new Refused(ROUND_ALREADY_INVOICED);
          disputeRound = round;
          roundPredicate = lte(deletionCharges.disputeRound, round);
          chargeFilter = (charge) => isBillableInRound(charge, round, liveInvoicedRounds);
        } else {
          // Include void late invoices so the new negative sequence number never reuses an earlier one.
          const existingLate = await tx
            .select({ disputeRound: invoices.disputeRound, status: invoices.status })
            .from(invoices)
            .where(and(eq(invoices.serviceEngagementId, input.engagementId), lt(invoices.disputeRound, 0)));
          const lateRows = existingLate.filter((row) => isLateRemovalsInvoice(row.disputeRound));
          if (lateRows.some((row) => row.status === 'draft')) {
            throw new Refused(LATE_INVOICE_DRAFT_EXISTS);
          }
          disputeRound = nextLateRemovalsNumber(lateRows.map((row) => row.disputeRound));
          const issuedRounds = await loadIssuedRounds(tx, input.engagementId);
          roundPredicate = gt(deletionCharges.disputeRound, 0);
          chargeFilter = (charge) => isBillableLate(charge, issuedRounds);
        }

        const candidates = await tx
          .select({
            id: deletionCharges.id,
            creditorName: deletionCharges.creditorName,
            itemType: deletionCharges.itemType,
            bureau: deletionCharges.bureau,
            amountCents: deletionCharges.amountCents,
            disputeRound: deletionCharges.disputeRound,
            status: deletionCharges.status,
            invoiceLineItemId: deletionCharges.invoiceLineItemId,
            reinsertionFlaggedAt: deletionCharges.reinsertionFlaggedAt,
          })
          .from(deletionCharges)
          .where(and(
            eq(deletionCharges.serviceEngagementId, input.engagementId),
            eq(deletionCharges.clientId, input.clientId),
            roundPredicate,
            eq(deletionCharges.status, 'verified'),
            isNull(deletionCharges.invoiceLineItemId),
            isNull(deletionCharges.reinsertionFlaggedAt),
          ))
          .orderBy(asc(deletionCharges.disputeRound), asc(deletionCharges.detectedAt), asc(deletionCharges.id))
          .for('update');
        const selected = candidates.filter((charge) =>
          chargeFilter({ ...charge, reinsertionFlaggedAt: charge.reinsertionFlaggedAt ?? null }));
        const charges = selected.map(({ id, creditorName, itemType, bureau, amountCents }) => ({
          id, creditorName, itemType, bureau, amountCents,
        }));

        const credits = await tx
          .select({
            chargeId: deletionCharges.id,
            creditorName: deletionCharges.creditorName,
            bureau: deletionCharges.bureau,
            amountCents: deletionCharges.amountCents,
          })
          .from(deletionCharges)
          .where(and(
            eq(deletionCharges.serviceEngagementId, input.engagementId),
            eq(deletionCharges.clientId, input.clientId),
            eq(deletionCharges.status, 'reversed'),
            isNull(deletionCharges.creditLineItemId),
            isNull(deletionCharges.refundPaymentId),
          ))
          .orderBy(asc(deletionCharges.reversedAt), asc(deletionCharges.id))
          .for('update');

        const composed = composeRoundLines(charges.map(readableCharge), credits.map(readableCharge));
        if (!composed.lines.some((line) => line.kind === 'deletion')) {
          throw new Refused<DraftRefusal>({
            result: 'rejected',
            status: 409,
            code: 'NOTHING_TO_BILL',
            error: isLate ? 'There are no late verified deletions to bill' : 'This round has no verified deletions to bill',
          });
        }

        const invoiceId = randomUUID();
        const deletionChargeIds = charges.map((charge) => charge.id);
        const chargeRounds = [...new Set(selected.map((charge) => charge.disputeRound))].sort((a, b) => a - b);
        await tx.insert(invoices).values({
          id: invoiceId,
          clientId: input.clientId,
          serviceEngagementId: input.engagementId,
          servicesRenderedEventId: null,
          invoiceNumber,
          amount: composed.totalCents,
          status: 'draft',
          disputeRound,
          servicesRendered: JSON.stringify(
            isLate
              ? { late_removals: true, deletion_charge_ids: deletionChargeIds }
              : { round: disputeRound, deletion_charge_ids: deletionChargeIds },
          ),
          description: encryptOptionalText(isLate ? 'Removals verified after their round was billed' : `Dispute round ${disputeRound}`),
          createdAt: input.now,
          updatedAt: input.now,
        });

        const lineRows = composed.lines.map((line) => ({
          id: randomUUID(),
          invoiceId,
          kind: line.kind as InvoiceLineKind,
          description: encryptInvoiceLineDescription(line.description),
          amountCents: line.amountCents,
          deletionChargeId: line.deletionChargeId,
          createdAt: input.now,
        }));
        await tx.insert(invoiceLineItems).values(lineRows);

        for (const line of lineRows) {
          const bound = line.kind === 'deletion'
            ? await tx
              .update(deletionCharges)
              .set({ invoiceLineItemId: line.id, updatedAt: input.now })
              .where(and(
                eq(deletionCharges.id, line.deletionChargeId),
                eq(deletionCharges.serviceEngagementId, input.engagementId),
                eq(deletionCharges.status, 'verified'),
                isNull(deletionCharges.invoiceLineItemId),
                isNull(deletionCharges.reinsertionFlaggedAt),
              ))
              .returning({ id: deletionCharges.id })
            : await tx
              .update(deletionCharges)
              .set({ creditLineItemId: line.id, updatedAt: input.now })
              .where(and(
                eq(deletionCharges.id, line.deletionChargeId),
                eq(deletionCharges.serviceEngagementId, input.engagementId),
                eq(deletionCharges.status, 'reversed'),
                isNull(deletionCharges.creditLineItemId),
                isNull(deletionCharges.refundPaymentId),
              ))
              .returning({ id: deletionCharges.id });
          // The rows are locked above, so a miss is a programming error: roll the draft back.
          if (bound.length !== 1) throw new Error(`Round draft could not bind charge ${line.deletionChargeId} to its line`);
        }

        const written = await tx
          .select({ amountCents: invoiceLineItems.amountCents })
          .from(invoiceLineItems)
          .where(eq(invoiceLineItems.invoiceId, invoiceId));
        if (sumCents(written) !== composed.totalCents) {
          throw new Error('Round draft lines do not add up to the invoice amount');
        }

        await tx.insert(paymentAuditLog).values({
          id: randomUUID(),
          clientId: input.clientId,
          invoiceId,
          action: 'round_invoice_drafted',
          details: JSON.stringify({
            invoice_number: invoiceNumber,
            service_engagement_id: input.engagementId,
            dispute_round: isLate ? null : disputeRound,
            ...(isLate ? { late_removals: true, charge_rounds: chargeRounds } : {}),
            amount: composed.totalCents,
            deletion_charge_ids: deletionChargeIds,
            applied_credit_charge_ids: composed.appliedCreditChargeIds,
            line_item_ids: lineRows.map((line) => line.id),
          }),
          performedById: input.actorUserId,
          ipAddress: input.ipAddress,
          createdAt: input.now,
        });

        return { result: 'created' as const, invoiceId, totalCents: composed.totalCents };
      });
    } catch (error) {
      if (error instanceof Refused) return error.refusal as DraftRefusal;
      const constraint = uniqueViolationConstraint(error);
      if (constraint === 'invoices_one_live_per_round') {
        return isLate ? LATE_INVOICE_DRAFT_EXISTS : ROUND_ALREADY_INVOICED;
      }
      if (constraint !== 'invoices_invoice_number_unique') throw error;
    }
  }

  throw new Error('Could not allocate a unique invoice number');
}

/**
 * Drafts the round's invoice from its verified, unbilled charges at their frozen prices, applying open
 * reinsertion credits while the total stays above zero. Charges keep `verified` and point at their line.
 */
export async function createRoundDraft(input: {
  clientId: string;
  engagementId: string;
  round: number;
  actorUserId: string;
  ipAddress: string | null;
  now: Date;
}): Promise<CreateRoundDraftResult> {
  return draftRoundOrLateInvoice({
    clientId: input.clientId,
    engagementId: input.engagementId,
    mode: { kind: 'round', round: input.round },
    actorUserId: input.actorUserId,
    ipAddress: input.ipAddress,
    now: input.now,
  });
}

/**
 * Drafts a late-removals invoice for all currently verified, unbilled charges of the engagement whose
 * own round already has an issued invoice. Stored with a negative `dispute_round` (-1, -2, ...).
 */
export async function createLateRemovalsDraft(input: {
  clientId: string;
  engagementId: string;
  actorUserId: string;
  ipAddress: string | null;
  now: Date;
}): Promise<CreateRoundDraftResult> {
  return draftRoundOrLateInvoice({
    clientId: input.clientId,
    engagementId: input.engagementId,
    mode: { kind: 'late_removals' },
    actorUserId: input.actorUserId,
    ipAddress: input.ipAddress,
    now: input.now,
  });
}

function money(amountCents: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amountCents / 100);
}

/**
 * Issues a round draft: re-checks the payable rule and the line total under the invoice lock, then
 * moves each deletion line's charge `verified -> invoiced`. The client email goes out after commit.
 */
export async function issueRoundInvoice(input: {
  invoiceId: string;
  actorUserId: string;
  ipAddress: string | null;
  now: Date;
}): Promise<IssueRoundInvoiceResult> {
  const notFound: IssueRefusal = { result: 'rejected', status: 404, code: 'NOT_FOUND', error: 'Invoice not found' };
  const notDraft: IssueRefusal = { result: 'rejected', status: 409, code: 'NOT_DRAFT', error: 'Only a draft round invoice can be issued' };

  const [invoice] = await db
    .select({ id: invoices.id, clientId: invoices.clientId, status: invoices.status, disputeRound: invoices.disputeRound, serviceEngagementId: invoices.serviceEngagementId })
    .from(invoices)
    .where(eq(invoices.id, input.invoiceId))
    .limit(1);
  if (!invoice) return notFound;
  if (await isClientArchived(invoice.clientId)) {
    return { result: 'rejected', status: 409, code: CLIENT_ARCHIVED_CODE, error: CLIENT_ARCHIVED_MESSAGE };
  }
  if (invoice.status !== 'draft' || invoice.disputeRound === null || !invoice.serviceEngagementId) return notDraft;

  const loaded = await loadPayableFacts(invoice.serviceEngagementId, input.now, invoice.id);
  if (!loaded) return notFound;
  const notPayable = (blockers: Blocker[]): IssueRefusal => ({
    result: 'rejected',
    status: 409,
    code: 'INVOICE_NOT_PAYABLE',
    error: 'This invoice cannot be issued yet',
    blockers,
  });
  const initial = decideInvoicePayable(loaded.facts);
  if (!initial.payable) return notPayable(initial.blockers);

  let issued: { clientId: string; invoiceNumber: string; amountCents: number };
  try {
    issued = await db.transaction(async (tx) => {
      const [locked] = await tx
        .select({
          id: invoices.id,
          clientId: invoices.clientId,
          status: invoices.status,
          amount: invoices.amount,
          invoiceNumber: invoices.invoiceNumber,
          disputeRound: invoices.disputeRound,
          serviceEngagementId: invoices.serviceEngagementId,
        })
        .from(invoices)
        .where(eq(invoices.id, invoice.id))
        .limit(1)
        .for('update');
      if (!locked) throw new Refused(notFound);
      if (locked.status !== 'draft' || locked.disputeRound === null || locked.serviceEngagementId !== invoice.serviceEngagementId) {
        throw new Refused(notDraft);
      }

      // Lock order everywhere: invoice, then engagement (shared), then lines and charges. A client cancellation that
      // committed after the facts were read above is seen here, and one still in flight waits until this issue commits
      // (see lockEngagementBillingFacts).
      const lockedEngagement = await lockEngagementBillingFacts(tx, locked.serviceEngagementId!);
      if (!lockedEngagement) throw new Refused(notFound);

      const lines = await tx
        .select({
          id: invoiceLineItems.id,
          kind: invoiceLineItems.kind,
          description: invoiceLineItems.description,
          amountCents: invoiceLineItems.amountCents,
          deletionChargeId: invoiceLineItems.deletionChargeId,
        })
        .from(invoiceLineItems)
        .where(eq(invoiceLineItems.invoiceId, locked.id))
        .orderBy(...LINE_ORDER);
      if (lines.length === 0 || sumCents(lines) !== locked.amount) {
        throw new Refused<IssueRefusal>({ result: 'rejected', status: 409, code: 'TOTAL_MISMATCH', error: 'The invoice total does not equal the sum of its lines' });
      }
      for (const line of lines) {
        try {
          readableInvoiceLineDescription(line.description);
        } catch (error) {
          logServerEvent({
            level: 'error',
            event: 'round_invoice.line_description_unreadable',
            resourceType: 'invoice',
            resourceId: locked.id,
            error,
          });
          throw new Refused<IssueRefusal>({
            result: 'rejected',
            status: 409,
            code: 'INVOICE_LINE_UNREADABLE',
            error: 'An invoice line description could not be read. Void this draft and bill the round again',
          });
        }
      }

      const chargeIds = lines.map((line) => line.deletionChargeId).filter((id): id is string => id !== null);
      const charges = chargeIds.length === 0 ? [] : await tx
        .select({
          id: deletionCharges.id,
          status: deletionCharges.status,
          invoiceLineItemId: deletionCharges.invoiceLineItemId,
          creditLineItemId: deletionCharges.creditLineItemId,
          refundPaymentId: deletionCharges.refundPaymentId,
          reinsertionFlaggedAt: deletionCharges.reinsertionFlaggedAt,
          serviceEngagementId: deletionCharges.serviceEngagementId,
        })
        .from(deletionCharges)
        .where(inArray(deletionCharges.id, chargeIds))
        .orderBy(asc(deletionCharges.id))
        .for('update');
      const chargeById = new Map(charges.map((charge) => [charge.id, charge]));

      // A deletion flagged as back on the report must not be billed; staff resolve the flag first.
      const flagged = lines.filter((line) => line.kind === 'deletion' && line.deletionChargeId && chargeById.get(line.deletionChargeId)?.reinsertionFlaggedAt);
      if (flagged.length > 0) {
        throw new Refused<IssueRefusal>({
          result: 'rejected',
          status: 409,
          code: 'REINSERTION_FLAGGED',
          error: 'A deletion on this invoice reappeared on a report. Resolve the reinsertion before issuing',
        });
      }

      // Each credit must still be open and applied by this very line, or the total would credit twice.
      for (const line of lines.filter((candidate) => candidate.kind === 'reinsertion_credit')) {
        const credited = line.deletionChargeId ? chargeById.get(line.deletionChargeId) : undefined;
        if (!credited || credited.status !== 'reversed' || credited.creditLineItemId !== line.id
          || credited.refundPaymentId !== null || credited.serviceEngagementId !== locked.serviceEngagementId) {
          throw new Refused<IssueRefusal>({
            result: 'rejected',
            status: 409,
            code: 'CREDIT_NOT_OPEN',
            error: 'A reinsertion credit on this invoice is no longer open. Void the draft and bill the round again',
          });
        }
      }

      // Re-decide with the line and engagement facts read under lock, so a charge or an engagement changed since the
      // first read cannot be issued.
      const lockedDecision = decideInvoicePayable({
        ...loaded.facts,
        engagement: lockedEngagement,
        invoiceLines: lines.map((line) => {
          const charge = line.deletionChargeId ? chargeById.get(line.deletionChargeId) : undefined;
          return {
            lineId: line.id,
            kind: line.kind,
            chargeStatus: charge?.status ?? null,
            chargeInvoiceLineItemId: charge?.invoiceLineItemId ?? null,
            chargeEngagementId: charge?.serviceEngagementId ?? null,
          };
        }),
      });
      if (!lockedDecision.payable) throw new Refused(notPayable(lockedDecision.blockers));

      const deletionLines = lines.filter((line) => line.kind === 'deletion');
      for (const line of deletionLines) {
        const charge = line.deletionChargeId ? chargeById.get(line.deletionChargeId) : undefined;
        // An issued line must bill a verified charge bound to this very line on this engagement.
        if (!charge || charge.status !== 'verified' || charge.invoiceLineItemId !== line.id
          || charge.serviceEngagementId !== locked.serviceEngagementId || !canTransition(charge.status, 'invoiced')) {
          throw new Refused(notPayable([{ kind: 'pay_per_delete_line_unverified' }]));
        }
      }

      const updatedInvoice = await tx
        .update(invoices)
        .set({ status: 'pending', issuedAt: input.now, updatedAt: input.now })
        .where(and(eq(invoices.id, locked.id), eq(invoices.status, 'draft')))
        .returning({ id: invoices.id });
      if (updatedInvoice.length !== 1) throw new Refused(notDraft);

      for (const line of deletionLines) {
        const chargeId = line.deletionChargeId!;
        const moved = await tx
          .update(deletionCharges)
          .set({ status: 'invoiced', updatedAt: input.now })
          .where(and(
            eq(deletionCharges.id, chargeId),
            eq(deletionCharges.status, 'verified'),
            eq(deletionCharges.invoiceLineItemId, line.id),
            isNull(deletionCharges.reinsertionFlaggedAt),
          ))
          .returning({ id: deletionCharges.id });
        if (moved.length !== 1) throw new Refused(notPayable([{ kind: 'pay_per_delete_line_unverified' }]));

        await tx.insert(paymentAuditLog).values({
          id: randomUUID(),
          clientId: locked.clientId,
          invoiceId: locked.id,
          action: 'deletion_charge_invoiced',
          details: JSON.stringify({ deletion_charge_id: chargeId, from: 'verified', to: 'invoiced', invoice_line_item_id: line.id }),
          performedById: input.actorUserId,
          ipAddress: input.ipAddress,
          createdAt: input.now,
        });
      }

      const late = isLateRemovalsInvoice(locked.disputeRound);
      await tx.insert(paymentAuditLog).values({
        id: randomUUID(),
        clientId: locked.clientId,
        invoiceId: locked.id,
        action: 'round_invoice_issued',
        details: JSON.stringify({
          invoice_number: locked.invoiceNumber,
          service_engagement_id: locked.serviceEngagementId,
          dispute_round: late ? null : locked.disputeRound,
          ...(late ? { late_removals: true } : {}),
          amount: locked.amount,
          previous_status: locked.status,
          status: 'pending',
          readiness_reason: 'payable_decision',
          line_item_ids: lines.map((line) => line.id),
        }),
        performedById: input.actorUserId,
        ipAddress: input.ipAddress,
        createdAt: input.now,
      });

      return { clientId: locked.clientId, invoiceNumber: locked.invoiceNumber, amountCents: locked.amount };
    });
  } catch (error) {
    if (error instanceof Refused) return error.refusal as IssueRefusal;
    throw error;
  }

  // The invoice is issued; a failed email must not undo or fail that.
  try {
    const config = await getPaymentsConfig();
    const earliestCollectionDate = holdExpiresAt(input.now, config.holdDays).toISOString().slice(0, 10);
    const sent = await triggerAutomation('invoice_issued', issued.clientId, {
      invoice_number: issued.invoiceNumber,
      amount: money(issued.amountCents),
      earliest_collection_date: earliestCollectionDate,
    }, { invoice_id: input.invoiceId });
    // Proof of the advance notice and the date it promised. Collection refuses NOTICE_MISSING without it.
    if (sent > 0) {
      await db.insert(paymentAuditLog).values({
        id: randomUUID(),
        clientId: issued.clientId,
        invoiceId: input.invoiceId,
        action: 'invoice_notice_sent',
        details: JSON.stringify({ earliest_collection_date: earliestCollectionDate, hold_days: config.holdDays }),
        performedById: input.actorUserId,
        ipAddress: input.ipAddress,
        createdAt: input.now,
      });
    }
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.lib.round_invoice.issue_email_failed', error });
  }

  return { result: 'issued' };
}

const RELEASABLE: readonly DeletionChargeStatus[] = ['verified', 'invoiced'];

type ChargeAudit = (clientId: string, action: string, details: Record<string, unknown>) => Promise<unknown>;

function auditWriter(tx: Tx, invoiceId: string, now: Date, actor: Actor): ChargeAudit {
  return (clientId, action, details) => tx.insert(paymentAuditLog).values({
    id: randomUUID(),
    clientId,
    invoiceId,
    action,
    details: JSON.stringify(details),
    performedById: actor.actorUserId,
    ipAddress: actor.ipAddress,
    createdAt: now,
  });
}

/**
 * The invoice that billed a reversed charge has given all its money back, so the charge's reinsertion
 * credit is already paid out by that refund. Records the refund on the charge, so the credit can never
 * be applied on a later invoice. A credit already applied on a live invoice cannot get here: the ledger
 * refuses a refund that would reach credited money (REFUND_EXCEEDS_UNCREDITED). If it does, the
 * transaction rolls back rather than pay the client twice.
 */
async function settleReversedCharge(
  tx: Tx,
  charge: { id: string; clientId: string; creditLineItemId: string | null },
  lineId: string,
  refundPaymentId: string,
  reason: 'invoice_voided' | 'invoice_refunded',
  now: Date,
  audit: ChargeAudit,
): Promise<void> {
  if (charge.creditLineItemId) {
    throw new Error(`Deletion charge ${charge.id} was credited on another invoice; refusing to settle it by refund as well`);
  }
  const updated = await tx
    .update(deletionCharges)
    .set({ refundPaymentId, updatedAt: now })
    .where(and(
      eq(deletionCharges.id, charge.id),
      eq(deletionCharges.status, 'reversed'),
      eq(deletionCharges.invoiceLineItemId, lineId),
      isNull(deletionCharges.creditLineItemId),
      isNull(deletionCharges.refundPaymentId),
    ))
    .returning({ id: deletionCharges.id });
  if (updated.length !== 1) throw new Error(`Could not settle the reinsertion credit of deletion charge ${charge.id}`);
  await audit(charge.clientId, 'reinsertion_credit_settled_by_refund', {
    deletion_charge_id: charge.id, refund_payment_id: refundPaymentId, invoice_line_item_id: lineId, reason,
  });
}

/** Locks every charge the lines name in id order, so all transactions that lock charges agree on order. */
async function lockChargesInIdOrder(tx: Tx, chargeIds: Array<string | null>): Promise<void> {
  const ids = [...new Set(chargeIds.filter((id): id is string => id !== null))].sort();
  if (ids.length === 0) return;
  await tx
    .select({ id: deletionCharges.id })
    .from(deletionCharges)
    .where(inArray(deletionCharges.id, ids))
    .orderBy(asc(deletionCharges.id))
    .for('update');
}

async function lockLineCharge(tx: Tx, chargeId: string) {
  const [charge] = await tx
    .select({
      id: deletionCharges.id,
      clientId: deletionCharges.clientId,
      status: deletionCharges.status,
      invoiceLineItemId: deletionCharges.invoiceLineItemId,
      creditLineItemId: deletionCharges.creditLineItemId,
      refundPaymentId: deletionCharges.refundPaymentId,
      reinsertionFlaggedAt: deletionCharges.reinsertionFlaggedAt,
    })
    .from(deletionCharges)
    .where(eq(deletionCharges.id, chargeId))
    .limit(1)
    .for('update');
  return charge;
}

const isOpenReversal = (charge: { status: DeletionChargeStatus; invoiceLineItemId: string | null; refundPaymentId?: string | null }, lineId: string) =>
  charge.status === 'reversed' && charge.invoiceLineItemId === lineId && !charge.refundPaymentId;

/**
 * Runs inside the void transaction. Deletion charges billed by the voided invoice return to `verified`
 * with no line, so a later round can bill them. A charge flagged as reinserted keeps its flag: it is not
 * billable until staff confirm the reinsertion (rejecting it) or dismiss the flag (billable again).
 * A reversed charge billed here was paid and then refunded (a void needs zero net paid), so its credit
 * is settled by this invoice's latest refund. Credits the invoice applied reopen for a later invoice.
 * Charges since bound elsewhere, or no longer billable (rejected, waived), are left alone.
 * Every row is locked first, so an update that misses is a programming error and rolls the void back.
 */
export async function releaseChargesForVoidedInvoice(
  tx: Tx,
  invoiceId: string,
  now: Date,
  actor: Actor = { actorUserId: null, ipAddress: null },
): Promise<void> {
  const lines = await tx
    .select({ id: invoiceLineItems.id, kind: invoiceLineItems.kind, deletionChargeId: invoiceLineItems.deletionChargeId })
    .from(invoiceLineItems)
    .where(and(eq(invoiceLineItems.invoiceId, invoiceId), isNotNull(invoiceLineItems.deletionChargeId)))
    .orderBy(...LINE_ORDER);
  await lockChargesInIdOrder(tx, lines.map((line) => line.deletionChargeId));

  const audit = auditWriter(tx, invoiceId, now, actor);
  const mustUpdate = (rows: unknown[], chargeId: string) => {
    if (rows.length !== 1) throw new Error(`Void could not release deletion charge ${chargeId}`);
  };
  let latestRefundId: string | null | undefined;
  const latestRefund = async (): Promise<string | null> => {
    if (latestRefundId === undefined) {
      const [refund] = await tx
        .select({ id: invoicePayments.id })
        .from(invoicePayments)
        .where(and(eq(invoicePayments.invoiceId, invoiceId), eq(invoicePayments.kind, 'refund')))
        .orderBy(desc(invoicePayments.receivedAt), desc(invoicePayments.createdAt), desc(invoicePayments.id))
        .limit(1);
      latestRefundId = refund?.id ?? null;
    }
    return latestRefundId;
  };

  for (const line of lines) {
    if (!line.deletionChargeId || (line.kind !== 'deletion' && line.kind !== 'reinsertion_credit')) continue;
    const charge = await lockLineCharge(tx, line.deletionChargeId);
    if (!charge) continue;

    if (line.kind === 'deletion') {
      if (isOpenReversal(charge, line.id)) {
        const refundId = await latestRefund();
        // Reversal needs money paid and a void needs it all refunded, so a refund must exist.
        if (!refundId) throw new Error(`Void found reversed deletion charge ${charge.id} with no refund on its invoice`);
        await settleReversedCharge(tx, charge, line.id, refundId, 'invoice_voided', now, audit);
        continue;
      }
      if (charge.invoiceLineItemId !== line.id || !RELEASABLE.includes(charge.status)) continue;
      if (charge.status !== 'verified' && !canTransition(charge.status, 'verified')) continue;
      mustUpdate(await tx
        .update(deletionCharges)
        .set({ status: 'verified', invoiceLineItemId: null, updatedAt: now })
        .where(and(eq(deletionCharges.id, charge.id), eq(deletionCharges.status, charge.status), eq(deletionCharges.invoiceLineItemId, line.id)))
        .returning({ id: deletionCharges.id }), charge.id);
      await audit(charge.clientId, 'deletion_charge_released', {
        deletion_charge_id: charge.id, from: charge.status, to: 'verified', invoice_line_item_id: line.id, reason: 'invoice_voided',
        reinsertion_flagged: charge.reinsertionFlaggedAt !== null,
      });
      continue;
    }

    if (charge.creditLineItemId !== line.id) continue;
    mustUpdate(await tx
      .update(deletionCharges)
      .set({ creditLineItemId: null, updatedAt: now })
      .where(and(eq(deletionCharges.id, charge.id), eq(deletionCharges.creditLineItemId, line.id)))
      .returning({ id: deletionCharges.id }), charge.id);
    await audit(charge.clientId, 'reinsertion_credit_released', {
      deletion_charge_id: charge.id, credit_line_item_id: line.id, reason: 'invoice_voided',
    });
  }
}

/**
 * Runs inside the refund transaction once an invoice's net paid reaches zero: every reversed charge it
 * billed is settled by that refund, so its open credit cannot also be applied to a later invoice.
 */
export async function settleCreditsForRefundedInvoice(
  tx: Tx,
  invoiceId: string,
  refundPaymentId: string,
  now: Date,
  actor: Actor = { actorUserId: null, ipAddress: null },
): Promise<void> {
  const lines = await tx
    .select({ id: invoiceLineItems.id, deletionChargeId: invoiceLineItems.deletionChargeId })
    .from(invoiceLineItems)
    .where(and(eq(invoiceLineItems.invoiceId, invoiceId), eq(invoiceLineItems.kind, 'deletion'), isNotNull(invoiceLineItems.deletionChargeId)))
    .orderBy(...LINE_ORDER);
  await lockChargesInIdOrder(tx, lines.map((line) => line.deletionChargeId));
  const audit = auditWriter(tx, invoiceId, now, actor);
  for (const line of lines) {
    if (!line.deletionChargeId) continue;
    const charge = await lockLineCharge(tx, line.deletionChargeId);
    if (!charge || !isOpenReversal(charge, line.id)) continue;
    await settleReversedCharge(tx, charge, line.id, refundPaymentId, 'invoice_refunded', now, audit);
  }
}

export interface RoundInvoiceView {
  id: string;
  invoiceNumber: string;
  serviceEngagementId: string | null;
  disputeRound: number | null;
  lateRemovals: boolean;
  status: string | null;
  amountCents: number;
  issuedAt: Date | null;
  createdAt: Date | null;
  lines: Array<{ id: string; kind: InvoiceLineKind; description: string; amountCents: number; deletionChargeId: string | null }>;
}

/** The client's live round invoices (drafts and issued), newest first, with their lines. */
export async function listRoundInvoices(clientId: string): Promise<RoundInvoiceView[]> {
  const rows = await db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      serviceEngagementId: invoices.serviceEngagementId,
      disputeRound: invoices.disputeRound,
      status: invoices.status,
      amountCents: invoices.amount,
      issuedAt: invoices.issuedAt,
      createdAt: invoices.createdAt,
    })
    .from(invoices)
    .where(and(eq(invoices.clientId, clientId), isNotNull(invoices.disputeRound), ne(invoices.status, 'void')))
    .orderBy(desc(invoices.createdAt));
  if (rows.length === 0) return [];

  const lines = await db
    .select({
      id: invoiceLineItems.id,
      invoiceId: invoiceLineItems.invoiceId,
      kind: invoiceLineItems.kind,
      description: invoiceLineItems.description,
      amountCents: invoiceLineItems.amountCents,
      deletionChargeId: invoiceLineItems.deletionChargeId,
      createdAt: invoiceLineItems.createdAt,
    })
    .from(invoiceLineItems)
    .where(inArray(invoiceLineItems.invoiceId, rows.map((row) => row.id)))
    .orderBy(...LINE_ORDER);

  const decryptedLines = lines.map((line) => {
    try {
      return { ...line, description: readableInvoiceLineDescription(line.description) };
    } catch (error) {
      logServerEvent({
        level: 'error',
        event: 'round_invoice.line_description_unreadable',
        resourceType: 'invoice_line_item',
        resourceId: line.id,
        error,
      });
      return { ...line, description: UNREADABLE_INVOICE_LINE_TEXT };
    }
  });

  return rows.map((row) => {
    const late = isLateRemovalsInvoice(row.disputeRound);
    const invoiceLines = decryptedLines
      .filter((line) => line.invoiceId === row.id)
      .sort((a, b) =>
        (LINE_KIND_ORDER[a.kind] - LINE_KIND_ORDER[b.kind])
        || ((a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0))
        || (a.description < b.description ? -1 : a.description > b.description ? 1 : 0)
        || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(({ invoiceId: _invoiceId, createdAt: _createdAt, ...line }) => line);
    return {
      ...row,
      disputeRound: late ? null : row.disputeRound,
      lateRemovals: late,
      lines: invoiceLines,
    };
  });
}
