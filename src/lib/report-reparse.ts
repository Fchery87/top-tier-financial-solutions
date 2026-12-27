import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import type { db } from '@/db/client';
import { creditAccounts, negativeItems, disputes, disputeCycles, deletionCharges, findingReviews, itemCorrections, fcraComplianceItems, serviceEngagements, personalInfoDisputes, inquiryDisputes } from '@/db/schema';
import {
  decryptCreditAccountData,
  decryptNegativeItemData,
  decryptPersonalInfoDisputeData,
  encryptCreditAccountData,
  encryptInquiryDisputeData,
  encryptNegativeItemData,
  encryptPersonalInfoDisputeData,
  readableCreditorName,
} from '@/lib/db-encryption';
import { snapshotItemIds } from '@/lib/disputes/dunning-notice';
import { parseSelection } from '@/lib/next-round';
import { canonicalBureau, normalizeCreditor } from '@/lib/tradeline-matching';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Account = typeof creditAccounts.$inferInsert;
type Item = typeof negativeItems.$inferInsert;
type PersonalInfo = typeof personalInfoDisputes.$inferInsert;
type Inquiry = typeof inquiryDisputes.$inferInsert;

export const BILLING_EVIDENCE_MESSAGE = 'This report is cited as evidence by a deletion charge or results verification, so a new parse cannot replace it.';

export class ReparseConflict extends Error {
  constructor(
    message = 'Existing report items could not be matched safely. Review the report before retrying.',
    readonly code: 'REPARSE_CONFLICT' | 'REPORT_IS_BILLING_EVIDENCE' = 'REPARSE_CONFLICT',
  ) {
    super(message);
  }
}

/** Run after locking the report, in a separate statement so committed citations are visible. */
export async function assertReplaceable(tx: Tx, reportId: string) {
  const [charge] = await tx.select({ id: deletionCharges.id }).from(deletionCharges).where(or(
    eq(deletionCharges.proofReportId, reportId), eq(deletionCharges.baselineReportId, reportId),
    eq(deletionCharges.reinsertionReportId, reportId),
  )).limit(1);
  const [verification] = charge ? [] : await tx.select({ id: serviceEngagements.id }).from(serviceEngagements)
    .where(eq(serviceEngagements.resultsVerificationReportId, reportId)).limit(1);
  if (charge || verification) throw new ReparseConflict(BILLING_EVIDENCE_MESSAGE, 'REPORT_IS_BILLING_EVIDENCE');
}

// Within a single immutable file use all available identity evidence, never
// the array position, a mutable balance, a correction, or the last four alone.
function accountKey(row: Account) {
  return JSON.stringify([canonicalBureau(row.bureau), normalizeCreditor(row.creditorName),
    row.accountNumber?.trim().toLowerCase() || null, row.dateOpened?.toISOString().slice(0, 10), row.accountType]);
}

function itemKey(row: Item) {
  return JSON.stringify([normalizeCreditor(row.creditorName), row.itemType, row.creditAccountId ?? null,
    !!row.onTransunion, !!row.onExperian, !!row.onEquifax, canonicalBureau(row.bureau)]);
}

function existingRows<T extends { id: string }>(rows: T[], key: (row: T) => string) {
  const byKey = new Map<string, T | null>();
  const used = new Set<string>();
  for (const row of rows) {
    const identity = key(row);
    // Ambiguous old groups are replaced only if every member is unreferenced.
    byKey.set(identity, byKey.has(identity) ? null : row);
  }
  return {
    take(next: T) {
      const match = byKey.get(key(next));
      if (match && used.has(match.id)) throw new ReparseConflict();
      if (match) used.add(match.id);
      return match;
    },
    remaining: () => rows.filter(row => !used.has(row.id)),
  };
}

// A personal-information or inquiry row is what the report says and nothing more, so rows with one key are
// interchangeable: each new row takes one, and the ids disputes cite survive a re-parse.
function personalInfoKey(row: PersonalInfo) {
  return JSON.stringify([canonicalBureau(row.bureau), row.type, row.value]);
}

function inquiryKey(row: Inquiry) {
  return JSON.stringify([normalizeCreditor(readableCreditorName(row.creditorName) ?? ''), canonicalBureau(row.bureau),
    row.inquiryDate?.toISOString().slice(0, 10) ?? null]);
}

function interchangeableRows<T extends { id: string }>(rows: T[], key: (row: T) => string) {
  const unused = new Map<string, T[]>();
  for (const row of rows) unused.set(key(row), [...(unused.get(key(row)) ?? []), row]);
  return {
    take(next: T, also: (row: T) => boolean = () => true) {
      const group = unused.get(key(next)) ?? [];
      const at = group.findIndex(also);
      return at < 0 ? undefined : group.splice(at, 1)[0];
    },
    remaining: () => [...unused.values()].flat(),
  };
}

// Drizzle skips undefined on UPDATE. Clear absent parser fields explicitly,
// without writing any staff-owned columns, primary keys or creation dates.
function parserFields<T extends Account | Item>({ id: _id, createdAt: _created, clientId: _client, creditReportId: _report, ...fields }: T) {
  return Object.fromEntries(Object.entries(fields).map(([field, value]) => [field, value ?? null]));
}

/** Called under the report claim's row lock. Any conflict rolls the entire replacement back. */
export async function beginReparse(tx: Tx, reportId: string, clientId: string) {
  const accountScope = and(eq(creditAccounts.creditReportId, reportId), eq(creditAccounts.clientId, clientId));
  const itemScope = and(eq(negativeItems.creditReportId, reportId), eq(negativeItems.clientId, clientId), eq(negativeItems.source, 'parsed'));
  const previousAccounts = await tx.select().from(creditAccounts).where(accountScope).for('update');
  const previousItems = await tx.select().from(negativeItems).where(itemScope).orderBy(negativeItems.id).for('update');
  const accounts = existingRows<Account>(previousAccounts.map(row => {
    const decrypted = decryptCreditAccountData(row as unknown as Record<string, unknown>);
    return {
      ...row,
      creditorName: String(decrypted.creditorName),
      accountNumber: typeof decrypted.accountNumber === 'string' ? decrypted.accountNumber : row.accountNumber,
    };
  }), accountKey);
  const items = existingRows<Item>(previousItems.map(row => ({ ...row,
    creditorName: String(decryptNegativeItemData(row).creditorName),
  })), itemKey);

  // Read on first use, which is before the first new row of the kind is written.
  const personalScope = and(eq(personalInfoDisputes.creditReportId, reportId), eq(personalInfoDisputes.clientId, clientId));
  const inquiryScope = and(eq(inquiryDisputes.creditReportId, reportId), eq(inquiryDisputes.clientId, clientId));
  let personalRows: ReturnType<typeof interchangeableRows<PersonalInfo>> | undefined;
  let inquiryRows: ReturnType<typeof interchangeableRows<Inquiry>> | undefined;
  /** Which of these personal-information or inquiry ids a draft list, a dispute or a letter snapshot names. */
  async function citedTypedIds(ids: string[]) {
    const wanted = new Set(ids);
    const drafts = await tx.select({ selection: disputeCycles.itemSelection }).from(disputeCycles)
      .where(and(eq(disputeCycles.clientId, clientId), eq(disputeCycles.status, 'draft'))).for('update');
    const named = await tx.select({ itemId: disputes.itemId }).from(disputes).where(inArray(disputes.itemId, ids));
    const letters = await tx.select({ snapshot: disputes.letterContextSnapshot }).from(disputes).where(eq(disputes.clientId, clientId));
    return new Set([
      ...drafts.flatMap(draft => parseSelection(draft.selection).map(entry => entry.itemId || entry.negativeItemId)),
      ...named.map(row => row.itemId),
      ...letters.flatMap(letter => snapshotItemIds(letter.snapshot)),
    ].filter((id): id is string => !!id && wanted.has(id)));
  }

  // When rows share a key and the parse lists fewer, the cited ones must get the ids.
  async function citedFirst<T extends { id: string }>(rows: T[], key: (row: T) => string) {
    if (new Set(rows.map(key)).size === rows.length) return interchangeableRows(rows, key);
    const cited = await citedTypedIds(rows.map(row => row.id));
    return interchangeableRows([...rows].sort((a, b) => Number(cited.has(b.id)) - Number(cited.has(a.id))), key);
  }

  const loadPersonalInfo = async () => personalRows ??= await citedFirst<PersonalInfo>(
    (await tx.select().from(personalInfoDisputes).where(personalScope).orderBy(personalInfoDisputes.id).for('update'))
      .map(row => ({ ...row, value: String(decryptPersonalInfoDisputeData(row).value) })),
    personalInfoKey,
  );
  const loadInquiries = async () => inquiryRows ??= await citedFirst<Inquiry>(
    await tx.select().from(inquiryDisputes).where(inquiryScope).orderBy(inquiryDisputes.id).for('update'),
    inquiryKey,
  );

  async function removeStaleTradelines() {
    const stale = items.remaining();
    const itemIds = stale.map(row => row.id);
    const accountIds = accounts.remaining().map(row => row.id);
    if (!itemIds.length && !accountIds.length) return;
    if (stale.some(row => row.disposition === 'not_disputing' || row.disputeReason || row.dispositionById)) throw new ReparseConflict();
    const corrections = await tx.select({ id: itemCorrections.id }).from(itemCorrections).where(and(
      eq(itemCorrections.creditReportId, reportId), isNull(itemCorrections.supersededAt),
      or(and(eq(itemCorrections.targetKind, 'credit_account'), inArray(itemCorrections.targetId, accountIds)),
        and(eq(itemCorrections.targetKind, 'negative_item'), inArray(itemCorrections.targetId, itemIds))),
    )).limit(1);
    if (corrections.length) throw new ReparseConflict();
    if (itemIds.length) {
      // As in next-round-store: lock the item before its draft cycle.
      const drafts = await tx.select({ selection: disputeCycles.itemSelection }).from(disputeCycles)
        .where(and(eq(disputeCycles.clientId, clientId), eq(disputeCycles.status, 'draft'))).for('update');
      if (drafts.some(draft => parseSelection(draft.selection).some(entry => itemIds.includes(entry.negativeItemId)))) throw new ReparseConflict();
      for (const table of [disputes, deletionCharges, findingReviews]) {
        const refs = await tx.select({ id: table.id }).from(table).where(inArray(table.negativeItemId, itemIds)).limit(1);
        if (refs.length) throw new ReparseConflict();
      }
      // A combined letter can name an item only in its snapshot, not in any column.
      const letters = await tx.select({ snapshot: disputes.letterContextSnapshot }).from(disputes).where(eq(disputes.clientId, clientId));
      if (letters.some(letter => snapshotItemIds(letter.snapshot).some(id => itemIds.includes(id)))) throw new ReparseConflict();
      await tx.delete(fcraComplianceItems).where(inArray(fcraComplianceItems.negativeItemId, itemIds));
      await tx.delete(negativeItems).where(and(itemScope, inArray(negativeItems.id, itemIds)));
    }
    if (accountIds.length) {
      const linked = await tx.select({ id: negativeItems.id }).from(negativeItems).where(inArray(negativeItems.creditAccountId, accountIds)).limit(1);
      if (linked.length) throw new ReparseConflict();
      await tx.delete(creditAccounts).where(and(accountScope, inArray(creditAccounts.id, accountIds)));
    }
  }

  async function removeStaleTypedRows() {
    // Rows the new parse no longer lists go only if nothing cites them, as for tradelines below.
    const personalIds = (await loadPersonalInfo()).remaining().map(row => row.id);
    const inquiryIds = (await loadInquiries()).remaining().map(row => row.id);
    const typedIds = [...personalIds, ...inquiryIds];
    if (typedIds.length) {
      if ((await citedTypedIds(typedIds)).size) throw new ReparseConflict();
      if (personalIds.length) await tx.delete(personalInfoDisputes).where(and(personalScope, inArray(personalInfoDisputes.id, personalIds)));
      if (inquiryIds.length) await tx.delete(inquiryDisputes).where(and(inquiryScope, inArray(inquiryDisputes.id, inquiryIds)));
    }
  }

  return {
    hasPreviousRows: !!(previousAccounts.length || previousItems.length),
    async saveAccount(row: Account) {
      const old = accounts.take(row);
      const stored = encryptCreditAccountData(row) as Account;
      if (!old) await tx.insert(creditAccounts).values(stored);
      else await tx.update(creditAccounts).set(parserFields(stored)).where(and(accountScope, eq(creditAccounts.id, old.id)));
      return old?.id ?? row.id;
    },
    async saveItem(row: Item) {
      const old = items.take(row);
      const stored = encryptNegativeItemData(row) as Item;
      if (!old) await tx.insert(negativeItems).values(stored);
      else {
        const { notes: _notes, ...fields } = parserFields(stored);
        await tx.update(negativeItems).set(fields).where(and(itemScope, eq(negativeItems.id, old.id)));
        await tx.delete(fcraComplianceItems).where(eq(fcraComplianceItems.negativeItemId, old.id));
      }
      return old?.id ?? row.id;
    },
    async savePersonalInfo(row: PersonalInfo) {
      // Same type, bureau and value: the stored row already says everything the new one does.
      const old = (await loadPersonalInfo()).take(row);
      if (!old) await tx.insert(personalInfoDisputes).values(encryptPersonalInfoDisputeData(row));
      return old?.id ?? row.id;
    },
    /** Takes the whole list, so every exact type match is made before a row is matched on the rest of its key. */
    async saveInquiries(rows: Inquiry[]) {
      const stored = await loadInquiries();
      const exact = rows.map(row => stored.take(row, old => (old.inquiryType ?? null) === (row.inquiryType ?? null)));
      const ids: string[] = [];
      for (const [index, row] of rows.entries()) {
        const old = exact[index] ?? stored.take(row);
        const encrypted = encryptInquiryDisputeData(row);
        if (!old) await tx.insert(inquiryDisputes).values(encrypted);
        else {
          await tx.update(inquiryDisputes).set({
            creditorName: encrypted.creditorName, bureau: row.bureau ?? null, inquiryDate: row.inquiryDate ?? null,
            inquiryType: row.inquiryType ?? null, isPastFcraLimit: row.isPastFcraLimit, daysSinceInquiry: row.daysSinceInquiry ?? null,
          }).where(and(inquiryScope, eq(inquiryDisputes.id, old.id)));
        }
        ids.push(old?.id ?? row.id);
      }
      return ids;
    },
    async finish() {
      await removeStaleTradelines();
      await removeStaleTypedRows();
    },
  };
}
