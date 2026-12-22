import { and, asc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import type { db } from '@/db/client';
import { creditReports, disputes, inquiryDisputes, negativeItems, personalInfoDisputes } from '@/db/schema';
import { calculateDisputeDeadlines } from '@/lib/dispute-automation';

type Reader = Pick<typeof db, 'select'>;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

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

/**
 * The same answer for a dispute being sent, read inside its transaction with the reports locked FOR SHARE, so a change
 * of the flag (which locks the report FOR UPDATE) either commits first and is seen, or waits and then sees the dispute
 * as sent. Lock order everywhere is report, then engagement, then dispute: call this before taking either of the others.
 */
export async function lockAnnualDisclosureForSend(tx: Tx, dispute: DisputeItemSource): Promise<boolean> {
  const reports = (await resolveDisputeReports(tx, dispute.clientId, [dispute])).get(dispute.id) ?? [];
  if (reports.length === 0) return false;
  const locked = await tx
    .select({ id: creditReports.id, isAnnualDisclosure: creditReports.isAnnualDisclosure })
    .from(creditReports)
    .where(and(eq(creditReports.clientId, dispute.clientId), inArray(creditReports.id, reports.map((report) => report.reportId))))
    .orderBy(asc(creditReports.id))
    .for('share');
  return locked.some((report) => report.isAnnualDisclosure);
}

/**
 * Gives the client's sent, unanswered disputes on this report the annual-disclosure dates, so the escalation runner does
 * not treat them as overdue early. The rows are locked, and Postgres re-checks the conditions on a row it had to wait
 * for. A date is only ever moved later. Returns how many disputes changed.
 */
export async function extendDisputesForAnnualReport(tx: Tx, clientId: string, reportId: string): Promise<number> {
  const open = await tx
    .select()
    .from(disputes)
    .where(and(
      eq(disputes.clientId, clientId),
      isNotNull(disputes.sentAt),
      isNull(disputes.responseReceivedAt),
      isNull(disputes.outcome),
      inArray(disputes.status, ['sent', 'in_progress', 'responded']),
    ))
    .orderBy(asc(disputes.id))
    .for('update');
  const reports = await resolveDisputeReports(tx, clientId, open);

  let extended = 0;
  for (const dispute of open) {
    if (!dispute.sentAt || !reports.get(dispute.id)?.some((report) => report.reportId === reportId)) continue;
    const annual = calculateDisputeDeadlines(dispute.sentAt, dispute.escalationPath, true);
    const later: { responseDeadline?: Date; escalationReadyAt?: Date } = {};
    if (!dispute.responseDeadline || dispute.responseDeadline < annual.responseDeadline) {
      later.responseDeadline = annual.responseDeadline;
    }
    // No escalation date means no automatic escalation is scheduled; none is created here.
    if (dispute.escalationReadyAt && dispute.escalationReadyAt < annual.escalationReadyAt) {
      later.escalationReadyAt = annual.escalationReadyAt;
    }
    if (!later.responseDeadline && !later.escalationReadyAt) continue;
    await tx.update(disputes).set({ ...later, updatedAt: new Date() }).where(eq(disputes.id, dispute.id));
    extended += 1;
  }
  return extended;
}
