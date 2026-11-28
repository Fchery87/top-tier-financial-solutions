import { randomUUID } from 'crypto';
import { and, eq, ne } from 'drizzle-orm';
import { db } from '@/db/client';
import { clientFeeTerms, paymentAuditLog, serviceEngagements } from '@/db/schema';
import { loadActiveSchedule } from '@/lib/fee-schedule-store';
import { parseFeePrices, priceTableHtml, renderPriceTable, type FeePrices } from '@/lib/fee-terms';
import { feeTermsHtml } from '@/lib/agreement-content';
import { uniqueViolationConstraint } from '@/lib/unique-violation';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type ClientFeeTermsRejection = {
  result: 'rejected';
  status: 404 | 409;
  code: 'ENGAGEMENT_NOT_FOUND' | 'NO_ACTIVE_SCHEDULE' | 'TERMS_EXIST' | 'NOT_FOUND' | 'LOCKED' | 'NOT_LOCKED';
  error: string;
};

const reject = (status: 404 | 409, code: ClientFeeTermsRejection['code'], error: string): ClientFeeTermsRejection => ({
  result: 'rejected',
  status,
  code,
  error,
});

const CURRENT = (engagementId: string) =>
  and(eq(clientFeeTerms.serviceEngagementId, engagementId), ne(clientFeeTerms.status, 'superseded'));

export async function loadCurrentTerms(engagementId: string) {
  const [row] = await db.select().from(clientFeeTerms).where(CURRENT(engagementId)).limit(1);
  if (!row) return null;
  return {
    id: row.id,
    status: row.status as 'draft' | 'locked',
    prices: parseFeePrices(row.prices),
    clientAgreementId: row.clientAgreementId,
  };
}

export async function loadLockedPrices(engagementId: string): Promise<FeePrices | null> {
  const terms = await loadCurrentTerms(engagementId);
  return terms?.status === 'locked' ? terms.prices : null;
}

async function audit(tx: Tx, action: string, row: { id: string; clientId: string }, now: Date, details: object, actorUserId?: string | null) {
  await tx.insert(paymentAuditLog).values({
    id: randomUUID(),
    clientId: row.clientId,
    action,
    details: JSON.stringify({ client_fee_terms_id: row.id, ...details }),
    performedById: actorUserId ?? null,
    createdAt: now,
  });
}

export async function createDraftTerms(input: {
  clientId: string;
  engagementId: string;
  now: Date;
  actorUserId?: string | null;
}): Promise<{ result: 'created'; id: string } | ClientFeeTermsRejection> {
  const [engagement] = await db
    .select({ id: serviceEngagements.id, serviceType: serviceEngagements.serviceType })
    .from(serviceEngagements)
    .where(and(eq(serviceEngagements.id, input.engagementId), eq(serviceEngagements.clientId, input.clientId)))
    .limit(1);
  if (!engagement) return reject(404, 'ENGAGEMENT_NOT_FOUND', 'Engagement not found for this client');

  const existing = await loadCurrentTerms(input.engagementId);
  if (existing) return reject(409, 'TERMS_EXIST', 'Fee terms already exist for this engagement');

  const schedule = await loadActiveSchedule();
  if (!schedule) return reject(409, 'NO_ACTIVE_SCHEDULE', 'There is no active fee schedule to copy prices from');

  let prices: FeePrices;
  if (engagement.serviceType === 'credit_audit') {
    if (schedule.prices.credit_audit === undefined) {
      return reject(409, 'NO_ACTIVE_SCHEDULE', 'The active fee schedule has no credit audit price');
    }
    prices = { deletion: { other: schedule.prices.deletion.other }, credit_audit: schedule.prices.credit_audit };
  } else {
    prices = { deletion: { ...schedule.prices.deletion } };
  }

  const id = randomUUID();
  try {
    await db.transaction(async (tx) => {
      await tx.insert(clientFeeTerms).values({
        id,
        clientId: input.clientId,
        serviceEngagementId: input.engagementId,
        sourceFeeScheduleId: schedule.id,
        sourceFeeScheduleVersion: schedule.version,
        prices: JSON.stringify(prices),
        status: 'draft',
        createdAt: input.now,
        updatedAt: input.now,
      });
      await audit(tx, 'client_fee_terms_created', { id, clientId: input.clientId }, input.now, {
        engagement_id: input.engagementId,
        fee_schedule_version: schedule.version,
        prices,
      }, input.actorUserId);
    });
  } catch (error) {
    if (uniqueViolationConstraint(error) === 'client_fee_terms_one_current_per_engagement') {
      return reject(409, 'TERMS_EXIST', 'Fee terms already exist for this engagement');
    }
    throw error;
  }
  return { result: 'created', id };
}

export async function updateDraftTerms(input: {
  engagementId: string;
  prices: FeePrices;
  now: Date;
  actorUserId?: string | null;
}): Promise<{ result: 'updated' } | ClientFeeTermsRejection> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(clientFeeTerms).where(CURRENT(input.engagementId)).limit(1).for('update');
    if (!row) return reject(404, 'NOT_FOUND', 'Fee terms not found for this engagement');
    if (row.status !== 'draft') return reject(409, 'LOCKED', 'Locked fee terms cannot be edited');
    await tx
      .update(clientFeeTerms)
      .set({ prices: JSON.stringify(input.prices), updatedAt: input.now })
      .where(eq(clientFeeTerms.id, row.id));
    await audit(tx, 'client_fee_terms_updated', row, input.now, { engagement_id: input.engagementId, prices: input.prices }, input.actorUserId);
    return { result: 'updated' as const };
  });
}

/** Staff-initiated: replaces locked terms with an editable draft copy so a new agreement can carry new prices. */
export async function supersedeTerms(
  engagementId: string,
  now: Date,
  actorUserId?: string | null,
): Promise<{ result: 'revised'; id: string } | ClientFeeTermsRejection> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(clientFeeTerms).where(CURRENT(engagementId)).limit(1).for('update');
    if (!row) return reject(404, 'NOT_FOUND', 'Fee terms not found for this engagement');
    if (row.status !== 'locked') return reject(409, 'NOT_LOCKED', 'Only locked fee terms can be revised');
    await tx.update(clientFeeTerms).set({ status: 'superseded', updatedAt: now }).where(eq(clientFeeTerms.id, row.id));
    const id = randomUUID();
    await tx.insert(clientFeeTerms).values({
      id,
      clientId: row.clientId,
      serviceEngagementId: row.serviceEngagementId,
      sourceFeeScheduleId: row.sourceFeeScheduleId,
      sourceFeeScheduleVersion: row.sourceFeeScheduleVersion,
      prices: row.prices,
      status: 'draft',
      createdAt: now,
      updatedAt: now,
    });
    await audit(tx, 'client_fee_terms_revised', { id, clientId: row.clientId }, now, {
      engagement_id: engagementId,
      superseded_client_fee_terms_id: row.id,
    }, actorUserId);
    return { result: 'revised' as const, id };
  });
}

/**
 * Called inside the agreement-send transaction. A draft is linked to the new agreement; locked terms
 * are left untouched and returned (a changed price needs supersedeTerms first). Null when no terms exist.
 */
export async function attachTermsToAgreement(
  tx: Tx,
  input: { engagementId: string; agreementId: string; now: Date },
): Promise<FeePrices | null> {
  const [row] = await tx.select().from(clientFeeTerms).where(CURRENT(input.engagementId)).limit(1).for('update');
  if (!row) return null;
  if (row.status === 'draft') {
    await tx
      .update(clientFeeTerms)
      .set({ clientAgreementId: input.agreementId, updatedAt: input.now })
      .where(eq(clientFeeTerms.id, row.id));
  }
  return parseFeePrices(row.prices);
}

/** Called inside the signing transaction: locks the draft linked to the agreement. */
export async function lockTermsForAgreement(tx: Tx, input: { agreementId: string; now: Date }): Promise<void> {
  const [row] = await tx
    .select()
    .from(clientFeeTerms)
    .where(and(eq(clientFeeTerms.clientAgreementId, input.agreementId), eq(clientFeeTerms.status, 'draft')))
    .limit(1)
    .for('update');
  if (!row) return;
  await tx
    .update(clientFeeTerms)
    .set({ status: 'superseded', updatedAt: input.now })
    .where(and(eq(clientFeeTerms.serviceEngagementId, row.serviceEngagementId), ne(clientFeeTerms.id, row.id), ne(clientFeeTerms.status, 'superseded')));
  await tx
    .update(clientFeeTerms)
    .set({ status: 'locked', lockedAt: input.now, updatedAt: input.now })
    .where(eq(clientFeeTerms.id, row.id));
  await audit(tx, 'client_fee_terms_locked', row, input.now, {
    engagement_id: row.serviceEngagementId,
    client_agreement_id: input.agreementId,
    prices: parseFeePrices(row.prices),
  });
}

export function describeTermsForAgreement(prices: FeePrices): { text: string; html: string } {
  const auditOnly = prices.credit_audit !== undefined && Object.keys(prices.deletion).length === 1;
  const heading = auditOnly
    ? 'Credit audit fee, charged after the audit report is delivered:'
    : 'Pay-per-deletion fees, charged only after each deletion is verified:';
  const text = [heading, ...renderPriceTable(prices)].join('\n');
  return { text, html: feeTermsHtml(heading) + priceTableHtml(prices) };
}
