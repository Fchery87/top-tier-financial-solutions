import { and, desc, eq, inArray, isNotNull, or } from 'drizzle-orm';
import { db } from '@/db/client';
import { disputes } from '@/db/schema';
import { normalizeCreditorName } from '@/lib/creditor-address-store';
import { parseDunningNoticeDate } from '@/lib/non-bureau-dispute';

export interface ResolvedDunningNoticeDate {
  /** What the letter states its window from. */
  letter: string | Date | null;
  /** What to record on the dispute: undefined keeps the recorded date, null clears it. */
  record: Date | null | undefined;
}

/**
 * The dunning notice date for one non-bureau letter. A date in the request wins; an explicit null clears it. A request
 * that leaves it out reuses a date already recorded on this client's dispute for the same item to the same recipient
 * (normalized creditor name), never another creditor's. The record carries the date the letter used, so the letter
 * and the dispute agree.
 */
export async function resolveDunningNoticeDate(input: {
  requested: unknown;
  clientId: string;
  itemIds: string[];
  creditorName: string | null | undefined;
}): Promise<ResolvedDunningNoticeDate> {
  const { requested } = input;
  if (requested === null) return { letter: null, record: null };
  if (typeof requested === 'string' && requested.trim()) return { letter: requested, record: parseDunningNoticeDate(requested) };
  if (requested !== undefined && requested !== '') return { letter: null, record: undefined };

  const ids = [...new Set(input.itemIds.filter(Boolean))];
  const recipient = input.creditorName ? normalizeCreditorName(input.creditorName) : '';
  if (ids.length === 0 || !recipient) return { letter: null, record: undefined };
  const rows = await db
    .select({ creditorName: disputes.creditorName, dunningNoticeDate: disputes.dunningNoticeDate })
    .from(disputes)
    .where(and(
      eq(disputes.clientId, input.clientId),
      isNotNull(disputes.dunningNoticeDate),
      or(inArray(disputes.itemId, ids), inArray(disputes.negativeItemId, ids)),
    ))
    .orderBy(desc(disputes.updatedAt))
    .limit(25);
  const stored = rows.find(row => row.creditorName && normalizeCreditorName(row.creditorName) === recipient)?.dunningNoticeDate;
  return stored ? { letter: stored, record: stored } : { letter: null, record: undefined };
}
