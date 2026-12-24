import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { negativeItems } from '@/db/schema';
import { readableCreditorName } from '@/lib/db-encryption';

/**
 * The original creditor of the dispute's own item, the same value the locked letter save reads, so the letter view and
 * the lint preview trust the creditors that saving trusts.
 */
export async function loadDisputeOriginalCreditor(dispute: { clientId: string; negativeItemId: string | null }): Promise<string | null> {
  if (!dispute.negativeItemId) return null;
  const [item] = await db
    .select({ originalCreditor: negativeItems.originalCreditor })
    .from(negativeItems)
    .where(and(eq(negativeItems.id, dispute.negativeItemId), eq(negativeItems.clientId, dispute.clientId)))
    .limit(1);
  return readableCreditorName(item?.originalCreditor);
}
