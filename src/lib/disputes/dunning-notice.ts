import { and, desc, eq, inArray, isNotNull, or } from 'drizzle-orm';
import { db } from '@/db/client';
import { disputes } from '@/db/schema';

/**
 * The dunning notice date a debt-validation letter states its window from. A date in the request wins; an explicit
 * null clears it; a request that leaves it out keeps the date already recorded on this client's dispute for the same
 * item, so a regenerated letter does not forget the window has elapsed.
 */
export async function resolveDunningNoticeDate(input: {
  requested: unknown;
  clientId: string;
  itemIds: string[];
}): Promise<string | Date | null> {
  if (input.requested === null) return null;
  if (typeof input.requested === 'string' && input.requested.trim()) return input.requested;
  if (input.requested !== undefined && input.requested !== '') return null;
  const ids = [...new Set(input.itemIds.filter(Boolean))];
  if (ids.length === 0) return null;
  const [stored] = await db
    .select({ dunningNoticeDate: disputes.dunningNoticeDate })
    .from(disputes)
    .where(and(
      eq(disputes.clientId, input.clientId),
      isNotNull(disputes.dunningNoticeDate),
      or(inArray(disputes.itemId, ids), inArray(disputes.negativeItemId, ids)),
    ))
    .orderBy(desc(disputes.updatedAt))
    .limit(1);
  return stored?.dunningNoticeDate ?? null;
}
