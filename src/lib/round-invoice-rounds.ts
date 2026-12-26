import { and, eq, gt, isNotNull, ne } from 'drizzle-orm';
import type { db } from '@/db/client';
import { invoices } from '@/db/schema';

type Reader = Pick<typeof db, 'select'>;

/** Positive dispute rounds of this engagement that already have a live (non-void) round invoice. */
export async function loadLiveInvoicedRounds(reader: Reader, engagementId: string): Promise<Set<number>> {
  const rows = await reader
    .select({ disputeRound: invoices.disputeRound })
    .from(invoices)
    .where(and(
      eq(invoices.serviceEngagementId, engagementId),
      isNotNull(invoices.disputeRound),
      gt(invoices.disputeRound, 0),
      ne(invoices.status, 'void'),
    ));
  return new Set(rows.flatMap((row) => (row.disputeRound !== null && row.disputeRound > 0 ? [row.disputeRound] : [])));
}

/** Positive dispute rounds of this engagement whose live invoice has been issued (status neither draft nor void). */
export async function loadIssuedRounds(reader: Reader, engagementId: string): Promise<Set<number>> {
  const rows = await reader
    .select({ disputeRound: invoices.disputeRound, status: invoices.status })
    .from(invoices)
    .where(and(
      eq(invoices.serviceEngagementId, engagementId),
      isNotNull(invoices.disputeRound),
      gt(invoices.disputeRound, 0),
      isNotNull(invoices.status),
      ne(invoices.status, 'draft'),
      ne(invoices.status, 'void'),
    ));
  return new Set(rows.flatMap((row) => {
    if (row.disputeRound === null || row.disputeRound <= 0) return [];
    if (row.status === 'draft' || row.status === 'void' || row.status === null) return [];
    return [row.disputeRound];
  }));
}
