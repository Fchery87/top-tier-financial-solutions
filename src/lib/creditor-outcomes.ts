import { db } from '@/db/client';
import { disputeOutcomes } from '@/db/schema';
import { readableCreditorName } from '@/lib/db-encryption';

/**
 * Recorded outcomes for per-creditor strategy learning, with the creditor name decrypted before
 * anything groups on it. An unreadable name is null, so its row joins no creditor.
 */
export async function loadCreditorOutcomeRows() {
  const rows = await db
    .select({
      creditorName: disputeOutcomes.creditorName,
      methodology: disputeOutcomes.methodology,
      itemType: disputeOutcomes.itemType,
      outcome: disputeOutcomes.outcome,
    })
    .from(disputeOutcomes);
  return rows.map((row) => ({ ...row, creditorName: readableCreditorName(row.creditorName) }));
}
