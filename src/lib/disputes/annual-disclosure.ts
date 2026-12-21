import { and, eq, inArray } from 'drizzle-orm';
import type { db } from '@/db/client';
import { creditReports, inquiryDisputes, negativeItems, personalInfoDisputes } from '@/db/schema';

type Reader = Pick<typeof db, 'select'>;

export interface DisputeItemSource {
  id: string;
  clientId: string;
  negativeItemId?: string | null;
  itemKind?: string | null;
  itemId?: string | null;
  letterContextSnapshot?: string | null;
}

export interface DisputeReport {
  reportId: string;
  isAnnualDisclosure: boolean;
}

const ITEM_TABLES = {
  tradeline: negativeItems,
  inquiry: inquiryDisputes,
  personal_info: personalInfoDisputes,
} as const;
type ItemKind = keyof typeof ITEM_TABLES;
const ITEM_KINDS = Object.keys(ITEM_TABLES) as ItemKind[];

function itemKind(kind: unknown): ItemKind | null {
  if (kind === 'personal') return 'personal_info';
  return ITEM_KINDS.find((known) => known === kind) ?? null;
}

/** The report-backed items a letter covers: its own item, plus the ids recorded in its context snapshot. */
function disputeItemRefs(dispute: DisputeItemSource): Array<{ kind: ItemKind; id: string }> {
  const refs: Array<{ kind: ItemKind; id: string }> = [];
  const add = (kind: unknown, id: unknown) => {
    const known = itemKind(kind);
    if (known && typeof id === 'string' && id) refs.push({ kind: known, id });
  };
  add('tradeline', dispute.negativeItemId);
  add(dispute.itemKind ?? 'tradeline', dispute.itemId);
  try {
    const items = (JSON.parse(dispute.letterContextSnapshot ?? '{}') as { items?: Array<{ kind?: unknown; id?: unknown }> }).items;
    if (Array.isArray(items)) for (const item of items) add(item?.kind, item?.id);
  } catch {
    // An unreadable snapshot records no items.
  }
  return refs;
}

/**
 * The credit reports behind each of one client's disputes, by dispute id. An older combined letter that recorded no item
 * ids resolves to none.
 */
export async function resolveDisputeReports(
  reader: Reader,
  clientId: string,
  list: DisputeItemSource[],
): Promise<Map<string, DisputeReport[]>> {
  const refs = new Map(list.map((dispute) => [dispute.id, disputeItemRefs(dispute)]));
  const reportsByItem = new Map<string, DisputeReport>();

  for (const kind of ITEM_KINDS) {
    const ids = [...new Set([...refs.values()].flat().filter((ref) => ref.kind === kind).map((ref) => ref.id))];
    if (ids.length === 0) continue;
    const table = ITEM_TABLES[kind];
    const rows = await reader
      .select({ itemId: table.id, reportId: creditReports.id, isAnnualDisclosure: creditReports.isAnnualDisclosure })
      .from(table)
      .innerJoin(creditReports, eq(table.creditReportId, creditReports.id))
      .where(and(eq(creditReports.clientId, clientId), inArray(table.id, ids)));
    for (const row of rows) reportsByItem.set(`${kind}:${row.itemId}`, row);
  }

  return new Map([...refs].map(([disputeId, items]) => [
    disputeId,
    items.flatMap((ref) => reportsByItem.get(`${ref.kind}:${ref.id}`) ?? []),
  ]));
}

/** True when any item of the letter comes from a free annual disclosure (45-day reinvestigation clock). */
export async function isAnnualDisclosureDispute(reader: Reader, dispute: DisputeItemSource): Promise<boolean> {
  const reports = await resolveDisputeReports(reader, dispute.clientId, [dispute]);
  return (reports.get(dispute.id) ?? []).some((report) => report.isAnnualDisclosure);
}
