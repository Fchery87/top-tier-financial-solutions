import { and, desc, eq, inArray, isNull, type SQL } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditAccounts, itemCorrections, negativeItems, type CorrectionField } from '@/db/schema';
import { decryptCreditAccountData, decryptItemCorrectionData, decryptNegativeItemData, readOptionalText, readableAccountRemarks } from '@/lib/db-encryption';
import { columnFor } from '@/lib/report-view/correction-fields';
import { applyCorrections, type CorrectionRecord } from '@/lib/report-view/corrections';

/**
 * Effective values: parsed rows with staff corrections applied. Letter generation, the dispute
 * wizard and letter findings read these. Deletion matching and billing proof never do; they read
 * the original parsed rows (see deletion-detection.ts).
 */

export type NegativeItemRow = typeof negativeItems.$inferSelect;
export type CreditAccountRow = typeof creditAccounts.$inferSelect;
export type Effective<T> = T & { correctedFields: CorrectionField[] };
export type EffectiveNegativeItem = Effective<NegativeItemRow>;
export type EffectiveCreditAccount = Effective<CreditAccountRow> & { accountNumberUnreadable?: true };

type Kind = 'credit_account' | 'negative_item';
type Target = { kind: Kind; id: string };

const targetKey = (kind: Kind, id: string) => `${kind}:${id}`;

/** Live (not superseded) corrections for the targets, in one query, keyed by `${kind}:${id}`. */
export async function loadLiveCorrections(targets: Target[], reader: Pick<typeof db, 'select'> = db): Promise<Map<string, CorrectionRecord[]>> {
  const byTarget = new Map<string, CorrectionRecord[]>();
  const ids = [...new Set(targets.map((target) => target.id))];
  if (ids.length === 0) return byTarget;
  const wanted = new Set(targets.map((target) => targetKey(target.kind, target.id)));
  const rows = await reader
    .select()
    .from(itemCorrections)
    .where(and(inArray(itemCorrections.targetId, ids), isNull(itemCorrections.supersededAt)));
  for (const row of rows) {
    const key = targetKey(row.targetKind, row.targetId);
    if (!wanted.has(key)) continue;
    const list = byTarget.get(key) ?? [];
    list.push(decryptItemCorrectionData(row));
    byTarget.set(key, list);
  }
  return byTarget;
}

/**
 * Pure: applies each row's live corrections. Rows must already be decrypted. A correction to a
 * column the row does not carry (a partial select) is left out rather than added to the row.
 */
export function applyLiveCorrections<T extends { id: string }>(kind: Kind, rows: T[], corrections: Map<string, CorrectionRecord[]>): Array<Effective<T>> {
  return rows.map((row) => {
    const records = (corrections.get(targetKey(kind, row.id)) ?? []).filter((record) => {
      const column = columnFor(kind, record.field);
      return column !== null && column in row;
    });
    const { row: effective, corrected } = applyCorrections(kind, row, records);
    const result = { ...effective, correctedFields: corrected };
    if (kind === 'credit_account' && corrected.includes('account_number') && 'accountNumberUnreadable' in result) {
      delete (result as { accountNumberUnreadable?: true }).accountNumberUnreadable;
    }
    return result;
  });
}

/** Loads and applies live corrections to rows the caller already read and decrypted. */
export async function withLiveCorrections<T extends { id: string }>(kind: Kind, rows: T[], reader: Pick<typeof db, 'select'> = db): Promise<Array<Effective<T>>> {
  if (rows.length === 0) return [];
  const corrections = await loadLiveCorrections(rows.map((row) => ({ kind, id: row.id })), reader);
  return applyLiveCorrections(kind, rows, corrections);
}

const decryptItem = (row: NegativeItemRow) => decryptNegativeItemData(row as unknown as Record<string, unknown>) as unknown as NegativeItemRow;
const decryptAccount = (row: CreditAccountRow): CreditAccountRow & { accountNumberUnreadable?: true } => {
  const decrypted = decryptCreditAccountData(row as unknown as Record<string, unknown>) as unknown as CreditAccountRow;
  const accountNumberRead = readOptionalText(row.accountNumber);
  return {
    ...decrypted,
    ...(row.remarks !== undefined ? { remarks: readableAccountRemarks(row.remarks) } : {}),
    ...(row.accountNumber !== undefined ? { accountNumber: accountNumberRead.value } : {}),
    ...(accountNumberRead.unreadable ? { accountNumberUnreadable: true as const } : {}),
  };
};

export type NegativeItemFilter = { ids: string[] } | { clientId: string; creditReportId?: string };

async function selectNegativeItems(filter: NegativeItemFilter, options: { includeNotDisputing?: boolean }, reader: Pick<typeof db, 'select'> = db): Promise<NegativeItemRow[]> {
  if ('ids' in filter && filter.ids.length === 0) return [];
  const conditions: SQL[] = 'ids' in filter
    ? [inArray(negativeItems.id, filter.ids)]
    : [eq(negativeItems.clientId, filter.clientId), ...(filter.creditReportId ? [eq(negativeItems.creditReportId, filter.creditReportId)] : [])];
  if (!options.includeNotDisputing) conditions.push(eq(negativeItems.disposition, 'disputable'));
  return reader
    .select()
    .from(negativeItems)
    .where(and(...conditions))
    .orderBy(desc(negativeItems.createdAt));
}

/**
 * The one way letter and wizard code reads negative items: decrypted, with live corrections
 * applied. Leaves out `not_disputing` items unless asked to include them.
 */
export async function loadEffectiveNegativeItems(
  filter: NegativeItemFilter,
  options: { includeNotDisputing?: boolean } = {},
  reader: Pick<typeof db, 'select'> = db,
): Promise<EffectiveNegativeItem[]> {
  const rows = (await selectNegativeItems(filter, options, reader)).map(decryptItem);
  return withLiveCorrections('negative_item', rows, reader);
}

/**
 * The client's negative items for these ids (not-disputing included), keyed by id, or null when
 * any id is not one of this client's negative items. Request ids are never trusted to be the
 * client's own: an item of another client counts as not found.
 */
export async function loadClientNegativeItems(clientId: string, ids: string[]): Promise<Map<string, EffectiveNegativeItem> | null> {
  const unique = [...new Set(ids)];
  const loaded = await loadEffectiveNegativeItems({ ids: unique }, { includeNotDisputing: true });
  const byId = new Map(loaded.filter((item) => item.clientId === clientId).map((item) => [item.id, item]));
  return unique.every((id) => byId.has(id)) ? byId : null;
}

/** Refusal for a negative item id that is not one of the client's items. */
export const NEGATIVE_ITEM_NOT_FOUND_BODY = { error: 'Negative item not found', code: 'NOT_FOUND' } as const;

/**
 * The audit summary counts, from effective item types. Mirrors ingestion (credit-analysis.ts): derogatory is every
 * item that is not a late payment. Analysis counts were computed from original values and would contradict a corrected item.
 */
export function effectiveAuditCounts(items: ReadonlyArray<{ itemType: string }>) {
  return {
    derogatoryCount: items.filter((item) => item.itemType !== 'late_payment').length,
    collectionsCount: items.filter((item) => item.itemType === 'collection').length,
    latePaymentCount: items.filter((item) => item.itemType === 'late_payment').length,
  };
}

/** Include unlinked accounts and items marked not disputing in the client's audit. */
export async function loadAuditItems(clientId: string) {
  const negItems = await loadEffectiveNegativeItems({ clientId }, { includeNotDisputing: true });
  const rows = await db.select().from(creditAccounts).where(eq(creditAccounts.clientId, clientId));
  return { negItems, accounts: await withLiveCorrections('credit_account', rows.map(decryptAccount)) };
}

/** Credit account rows by id, decrypted, with live corrections applied. */
export async function loadEffectiveCreditAccounts(ids: string[], reader: Pick<typeof db, 'select'> = db): Promise<EffectiveCreditAccount[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const rows = (await reader.select().from(creditAccounts).where(inArray(creditAccounts.id, unique))).map(decryptAccount);
  return withLiveCorrections('credit_account', rows, reader);
}

/** A client's credit account rows sharing any of these tradeline keys, decrypted, with live corrections applied. */
export async function loadEffectiveCreditAccountsByTradelineKey(clientId: string, keys: string[], reader: Pick<typeof db, 'select'> = db): Promise<EffectiveCreditAccount[]> {
  const unique = [...new Set(keys)];
  if (unique.length === 0) return [];
  const rows = (await reader
    .select()
    .from(creditAccounts)
    .where(and(eq(creditAccounts.clientId, clientId), inArray(creditAccounts.tradelineKey, unique)))).map(decryptAccount);
  return withLiveCorrections('credit_account', rows, reader);
}

/**
 * Effective negative items, each with its linked credit account (also effective) or null.
 * One corrections query covers both.
 */
export async function loadEffectiveNegativeItemsWithAccounts(
  filter: NegativeItemFilter,
  options: { includeNotDisputing?: boolean } = {},
): Promise<Array<EffectiveNegativeItem & { account: EffectiveCreditAccount | null }>> {
  const items = (await selectNegativeItems(filter, options)).map(decryptItem);
  if (items.length === 0) return [];
  const accountIds = [...new Set(items.map((item) => item.creditAccountId).filter((id): id is string => Boolean(id)))];
  const accounts = accountIds.length === 0
    ? []
    : (await db.select().from(creditAccounts).where(inArray(creditAccounts.id, accountIds))).map(decryptAccount);
  const corrections = await loadLiveCorrections([
    ...items.map((item) => ({ kind: 'negative_item' as const, id: item.id })),
    ...accounts.map((account) => ({ kind: 'credit_account' as const, id: account.id })),
  ]);
  const effectiveAccounts = new Map(applyLiveCorrections('credit_account', accounts, corrections).map((account) => [account.id, account]));
  return applyLiveCorrections('negative_item', items, corrections).map((item) => ({
    ...item,
    account: item.creditAccountId ? effectiveAccounts.get(item.creditAccountId) ?? null : null,
  }));
}

/**
 * Ids among these that are the client's negative items marked not disputing. One query; none when
 * the list is empty. Ids that are not negative items (inquiries, personal info, free-form entries) never match.
 */
export async function findNotDisputingItemIds(clientId: string, ids: string[]): Promise<string[]> {
  const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))];
  if (unique.length === 0) return [];
  const rows = await db
    .select({ id: negativeItems.id, disposition: negativeItems.disposition })
    .from(negativeItems)
    .where(and(eq(negativeItems.clientId, clientId), inArray(negativeItems.id, unique), eq(negativeItems.disposition, 'not_disputing')));
  return rows.filter((row) => row.disposition === 'not_disputing').map((row) => row.id);
}

/** Refusal for a not-disputing item: it cannot go into a new letter, draft or round. */
export const NOT_DISPUTABLE_BODY = {
  error: 'This item is marked not disputing. Set it back to disputable before adding it to a letter or round.',
  code: 'NOT_DISPUTABLE',
} as const;
