import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import type { db } from '@/db/client';
import { creditAccounts, negativeItems, disputes, disputeCycles, deletionCharges, findingReviews, itemCorrections, fcraComplianceItems, serviceEngagements, personalInfoDisputes, inquiryDisputes } from '@/db/schema';
import { decryptCreditAccountData, decryptNegativeItemData, encryptCreditAccountData, encryptNegativeItemData } from '@/lib/db-encryption';
import { snapshotItemIds } from '@/lib/disputes/dunning-notice';
import { parseSelection } from '@/lib/next-round';
import { canonicalBureau, normalizeCreditor } from '@/lib/tradeline-matching';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Account = typeof creditAccounts.$inferInsert;
type Item = typeof negativeItems.$inferInsert;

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
  const accounts = existingRows<Account>(previousAccounts.map(row => ({ ...row,
    creditorName: String(decryptCreditAccountData(row).creditorName),
  })), accountKey);
  const items = existingRows<Item>(previousItems.map(row => ({ ...row,
    creditorName: String(decryptNegativeItemData(row).creditorName),
  })), itemKey);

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
    async finish() {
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
      const drafts = await tx.select({ selection: disputeCycles.itemSelection }).from(disputeCycles)
        .where(and(eq(disputeCycles.clientId, clientId), eq(disputeCycles.status, 'draft'))).for('update');
      const draftSelections = drafts.flatMap(draft => parseSelection(draft.selection));
      const personalIds = draftSelections.filter(entry => entry.itemKind === 'personal_info').map(entry => entry.itemId || entry.negativeItemId);
      const inquiryIds = draftSelections.filter(entry => entry.itemKind === 'inquiry').map(entry => entry.itemId || entry.negativeItemId);
      if (personalIds.length) {
        const referenced = await tx.select({ id: personalInfoDisputes.id }).from(personalInfoDisputes)
          .where(and(eq(personalInfoDisputes.clientId, clientId), eq(personalInfoDisputes.creditReportId, reportId), inArray(personalInfoDisputes.id, personalIds))).limit(1);
        if (referenced.length) throw new ReparseConflict();
      }
      if (inquiryIds.length) {
        const referenced = await tx.select({ id: inquiryDisputes.id }).from(inquiryDisputes)
          .where(and(eq(inquiryDisputes.clientId, clientId), eq(inquiryDisputes.creditReportId, reportId), inArray(inquiryDisputes.id, inquiryIds))).limit(1);
        if (referenced.length) throw new ReparseConflict();
      }
      if (accountIds.length) {
        const linked = await tx.select({ id: negativeItems.id }).from(negativeItems).where(inArray(negativeItems.creditAccountId, accountIds)).limit(1);
        if (linked.length) throw new ReparseConflict();
        await tx.delete(creditAccounts).where(and(accountScope, inArray(creditAccounts.id, accountIds)));
      }
    },
  };
}
