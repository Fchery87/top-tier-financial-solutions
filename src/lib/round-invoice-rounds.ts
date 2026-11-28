import { and, eq, isNotNull, ne } from 'drizzle-orm';
import type { db } from '@/db/client';
import { invoices } from '@/db/schema';

type Reader = Pick<typeof db, 'select'>;

/** Dispute rounds of this engagement that already have a live (non-void) round invoice. */
export async function loadLiveInvoicedRounds(reader: Reader, engagementId: string): Promise<Set<number>> {
  const rows = await reader
    .select({ disputeRound: invoices.disputeRound })
    .from(invoices)
    .where(and(eq(invoices.serviceEngagementId, engagementId), isNotNull(invoices.disputeRound), ne(invoices.status, 'void')));
  return new Set(rows.flatMap((row) => (row.disputeRound === null ? [] : [row.disputeRound])));
}
