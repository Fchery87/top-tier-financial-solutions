import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { db } from '@/db/client';
import { creditReports } from '@/db/schema';
import { DECRYPTION_FAILED, readOptionalText, readableIdentity } from '@/lib/db-encryption';
import { isHeldReparse } from '@/lib/report-hold';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class BillingEvidenceError extends Error {}

export function billingIdentity(value: string) {
  const identity = readableIdentity(value);
  if (!identity) throw new BillingEvidenceError('Unreadable billing identity.');
  return identity;
}

/** Optional billing identity (such as an account number): null/empty stays null, unreadable ciphertext fails closed. */
export function billingOptionalIdentity(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  const read = readOptionalText(value);
  if (read.unreadable) throw new BillingEvidenceError('Unreadable billing identity.');
  if (read.value === null) return null;
  const trimmed = read.value.trim();
  if (!trimmed) return null;
  if (trimmed === DECRYPTION_FAILED || /^(?:v\d+:|[a-f0-9]{32}:)/i.test(trimmed)) {
    throw new BillingEvidenceError('Unreadable billing identity.');
  }
  return read.value;
}

export function refuseUnreliableEvidence(error: unknown) {
  if (!(error instanceof BillingEvidenceError)) throw error;
  return { result: 'rejected' as const, status: 409, code: 'BILLING_EVIDENCE_UNAVAILABLE',
    error: 'Billing evidence changed or could not be read. Check the report before retrying.' };
}

// Short-lived optimistic token only. A completed re-parse can leave the same date,
// status and even millisecond timestamp, but it always writes a new report tuple.
export const reportVersion = sql<string>`${creditReports}.xmin::text`;

export async function lockBillingEvidence(tx: Tx, clientId: string, evidence: { id: string; version: string | undefined }[]) {
  const rows = await tx.select({ id: creditReports.id, version: reportVersion, parseStatus: creditReports.parseStatus,
    parserReviewStatus: creditReports.parserReviewStatus, rawData: creditReports.rawData, parseStartedAt: creditReports.parseStartedAt })
    .from(creditReports).where(and(eq(creditReports.clientId, clientId), inArray(creditReports.id, [...new Set(evidence.map(e => e.id))])))
    .orderBy(asc(creditReports.id)).for('update');
  const locked = new Map(rows.map(row => [row.id, row]));
  for (const { id, version } of evidence) {
    const row = locked.get(id);
    // A re-parse held for review must not be newly cited: approval would then be refused as billing evidence forever.
    // isHeldReparse needs the raw_data hold marker, not just the status (legacy reports default to needs_review).
    if (!version || row?.version !== version || row.parseStatus === 'processing' || isHeldReparse(row)) {
      throw new BillingEvidenceError('Billing evidence changed. Retry the check.');
    }
  }
  return locked;
}
