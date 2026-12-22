import { and, desc, eq, inArray, isNotNull, isNull, or, type SQL } from 'drizzle-orm';
import { db } from '@/db/client';
import { disputes } from '@/db/schema';
import { decryptDisputeData, readableDecryptedValue } from '@/lib/db-encryption';
import { normalizeCreditorName } from '@/lib/creditor-address-store';
import { parseDunningNoticeDate } from '@/lib/non-bureau-dispute';

const PAGE_SIZE = 25;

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
  // Only a record for one of these items qualifies, never another item's date: the date asserts a per-debt window. An
  // exact item-specific record wins; a combined letter's record (no item id of its own) qualifies only when the item
  // ids it recorded include a requested item. A legacy combined record with no recorded ids never qualifies.
  const wanted = new Set(ids);
  const exact = await findDate(input.clientId, recipient, or(inArray(disputes.itemId, ids), inArray(disputes.negativeItemId, ids)), () => true);
  const covered = exact ?? await findDate(
    input.clientId,
    recipient,
    and(isNull(disputes.itemId), isNull(disputes.negativeItemId)),
    row => snapshotItemIds(row.letterContextSnapshot).some(id => wanted.has(id)),
  );
  return covered ? { letter: covered, record: covered } : { letter: null, record: undefined };
}

export function snapshotItemIds(snapshot: string | null): string[] {
  if (!snapshot) return [];
  try {
    const items = (JSON.parse(snapshot) as { items?: Array<{ id?: unknown }> }).items;
    return Array.isArray(items) ? items.flatMap(item => (typeof item?.id === 'string' ? [item.id] : [])) : [];
  } catch {
    return [];
  }
}

/** The newest recorded date for this recipient among rows the filter and the check accept, read page by page until the candidates run out. */
async function findDate(
  clientId: string,
  recipient: string,
  scope: SQL | undefined,
  qualifies: (row: { letterContextSnapshot: string | null }) => boolean,
): Promise<Date | null> {
  // Reads until the candidates run out: the scope is one client's disputes for the requested items, so it stays small.
  for (let page = 0; ; page++) {
    const rows = await db
      .select({ creditorName: disputes.creditorName, dunningNoticeDate: disputes.dunningNoticeDate, letterContextSnapshot: disputes.letterContextSnapshot })
      .from(disputes)
      .where(and(eq(disputes.clientId, clientId), isNotNull(disputes.dunningNoticeDate), scope))
      .orderBy(desc(disputes.updatedAt), desc(disputes.id))
      .limit(PAGE_SIZE)
      .offset(page * PAGE_SIZE);
    // The stored name is encrypted at rest: compare the readable name, never the ciphertext.
    const match = rows.find((row) => {
      if (!qualifies(row)) return false;
      const name = readableDecryptedValue(String(decryptDisputeData({ creditorName: row.creditorName }).creditorName ?? ''));
      return name !== null && normalizeCreditorName(name) === recipient;
    });
    if (match?.dunningNoticeDate) return match.dunningNoticeDate;
    if (rows.length < PAGE_SIZE) break;
  }
  return null;
}
