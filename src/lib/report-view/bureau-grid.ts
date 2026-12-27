import { cache } from 'react';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditAccounts, creditReports, deletionCharges, disputeOutcomes, disputes, negativeItems, user } from '@/db/schema';
import { analyzeNegativeItem } from '@/lib/ai-letter-generator';
import { loadComparableTradelines } from '@/lib/cross-bureau-loader';
import { findCrossBureauMismatches } from '@/lib/cross-bureau-findings';
import { decryptCreditAccountData, decryptNegativeItemData, readableAccountRemarks, readableMatchSignals } from '@/lib/db-encryption';
import { typeChoicesOf } from '@/lib/deletion-type-choices';
import { loadTimelineFindings } from '@/lib/item-timeline-loader';
import { loadClientResidenceState } from '@/lib/letter-consumer-identity';
import { loadDraftCycle, roundEngagementFor } from '@/lib/next-round-store';
import {
  buildBureauGrid,
  crossBureauFindingInput,
  effectiveReportRows,
  timelineFindingInput,
  type BureauGridAccount,
  type BureauGridInput,
  type GridSummary,
} from '@/lib/report-view/bureau-grid-model';
import { loadCorrections } from '@/lib/report-view/corrections-store';
import type { CreditAccountRow, NegativeItemRow } from '@/lib/report-view/effective-items';

// Pure parts live in bureau-grid-model.ts so client components can import them without the database.
export * from '@/lib/report-view/bureau-grid-model';

const decryptAccount = (row: CreditAccountRow) => {
  const decrypted = decryptCreditAccountData(row as unknown as Record<string, unknown>) as unknown as CreditAccountRow;
  return row.remarks !== undefined ? { ...decrypted, remarks: readableAccountRemarks(row.remarks) } : decrypted;
};
const decryptItem = (row: NegativeItemRow) => decryptNegativeItemData(row as unknown as Record<string, unknown>) as unknown as NegativeItemRow;

/** Staff still have to choose which item type sets this charge's price, so its stored amount is only a placeholder. */
function awaitsTypeChoice(charge: { status: string; matchSignals: string | null }): boolean {
  if (charge.status !== 'detected' && charge.status !== 'needs_review') return false;
  try {
    return typeChoicesOf(JSON.parse(readableMatchSignals(charge.matchSignals) ?? 'null')) !== null;
  } catch {
    // The billing tab reports unreadable evidence and refuses to verify it.
    return false;
  }
}

const iso = (date: Date | null) => date?.toISOString() ?? null;

/** The reason the wizard's auto-select analysis would pick first for this item, on effective values. */
function suggestReasonCodes(
  input: Pick<BureauGridInput, 'accounts' | 'negativeItems' | 'corrections' | 'disputes'>,
  clientState: string | null,
): Record<string, string | null> {
  const effective = effectiveReportRows(input);
  const suggestions: Record<string, string | null> = {};
  for (const { row: item } of effective.items.values()) {
    const account = item.creditAccountId ? effective.accounts.get(item.creditAccountId)?.row ?? null : null;
    const rounds = input.disputes.filter((dispute) => dispute.negativeItemId === item.id).map((dispute) => dispute.round ?? 1);
    const round = rounds.length > 0 ? Math.max(...rounds) + 1 : 1;
    const analysis = analyzeNegativeItem({
      clientState,
      id: item.id,
      creditorName: item.creditorName,
      originalCreditor: item.originalCreditor,
      itemType: item.itemType,
      amount: item.amount,
      dateReported: iso(item.dateReported),
      dateOfFirstDelinquency: iso(item.dateOfFirstDelinquency),
      bureauStatedRemovalDate: iso(item.bureauStatedRemovalDate),
      dateOfLastActivity: iso(item.dateOfLastActivity),
      bureau: item.bureau,
      riskSeverity: item.riskSeverity,
      accountStatus: account?.accountStatus ?? null,
      accountType: account?.accountType ?? null,
      currentBalance: account?.balance ?? null,
      creditLimit: account?.creditLimit ?? null,
      highCredit: account?.highCredit ?? null,
      pastDueAmount: account?.pastDueAmount ?? null,
      paymentStatus: account?.paymentStatus ?? null,
      dateOpened: iso(account?.dateOpened ?? null),
      remarks: account?.remarks ?? null,
      monthlyPayment: account?.monthlyPayment ?? null,
      dateOfLastPayment: iso(account?.dateOfLastPayment ?? null),
    }, round);
    suggestions[item.id] = analysis.autoReasonCodes[0] ?? null;
  }
  return suggestions;
}

/** The draft round that adds from this report go into (resolved as `addToNextRound` does), as grid entries. */
async function loadReportRound(clientId: string, reportEngagementId: string | null): Promise<BureauGridInput['nextRound']> {
  const engagementId = await roundEngagementFor(db, clientId, reportEngagementId);
  const draft = engagementId ? await loadDraftCycle(engagementId) : null;
  return (draft?.selection ?? []).map((entry) => ({ negativeItemId: entry.negativeItemId, bureaus: entry.bureaus }));
}

/**
 * The side-by-side bureau grid for one of the client's reports, on effective (corrected) values.
 * Null when the report is not the client's.
 */
export const loadBureauGrid = cache(async (clientId: string, reportId: string): Promise<{ accounts: BureauGridAccount[]; summary: GridSummary } | null> => {
  const [report] = await db
    .select({ id: creditReports.id, serviceEngagementId: creditReports.serviceEngagementId })
    .from(creditReports)
    .where(and(eq(creditReports.id, reportId), eq(creditReports.clientId, clientId)))
    .limit(1);
  if (!report) return null;

  const [accountRows, itemRows, corrections, comparableRows, timelineFindings, clientState, nextRound] = await Promise.all([
    db.select().from(creditAccounts)
      .where(and(eq(creditAccounts.clientId, clientId), eq(creditAccounts.creditReportId, reportId)))
      .orderBy(asc(creditAccounts.createdAt), asc(creditAccounts.id)),
    db.select().from(negativeItems)
      .where(and(eq(negativeItems.clientId, clientId), eq(negativeItems.creditReportId, reportId)))
      .orderBy(asc(negativeItems.createdAt), asc(negativeItems.id)),
    loadCorrections(clientId, reportId),
    loadComparableTradelines(clientId, reportId),
    loadTimelineFindings(clientId, reportId),
    loadClientResidenceState(clientId),
    loadReportRound(clientId, report.serviceEngagementId),
  ]);
  const accounts = accountRows.map(decryptAccount);
  const items = itemRows.map(decryptItem);
  const itemIds = items.map((item) => item.id);

  const [disputeRows, chargeRows] = itemIds.length === 0
    ? [[], []]
    : await Promise.all([
      db.select({ id: disputes.id, negativeItemId: disputes.negativeItemId, bureau: disputes.bureau, round: disputes.round, status: disputes.status, outcome: disputes.outcome })
        .from(disputes)
        .where(and(eq(disputes.clientId, clientId), inArray(disputes.negativeItemId, itemIds)))
        .orderBy(asc(disputes.round), asc(disputes.createdAt)),
      db.select({ id: deletionCharges.id, negativeItemId: deletionCharges.negativeItemId, bureau: deletionCharges.bureau, status: deletionCharges.status, amountCents: deletionCharges.amountCents, matchSignals: deletionCharges.matchSignals })
        .from(deletionCharges)
        .where(and(eq(deletionCharges.clientId, clientId), inArray(deletionCharges.negativeItemId, itemIds))),
    ]);

  const disputeIds = disputeRows.map((dispute) => dispute.id);
  const actorIds = [...new Set(corrections.map((record) => record.createdById).filter((id): id is string => Boolean(id)))];
  const [outcomeRows, actorRows] = await Promise.all([
    disputeIds.length === 0 ? [] : db
      .select({ disputeId: disputeOutcomes.disputeId, outcome: disputeOutcomes.outcome })
      .from(disputeOutcomes)
      .where(inArray(disputeOutcomes.disputeId, disputeIds))
      .orderBy(desc(disputeOutcomes.createdAt)),
    actorIds.length === 0 ? [] : db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, actorIds)),
  ]);
  // Newest recorded outcome wins; otherwise the dispute's own outcome column.
  const newestOutcome = new Map<string, string>();
  for (const row of outcomeRows) if (!newestOutcome.has(row.disputeId)) newestOutcome.set(row.disputeId, row.outcome);

  const gridDisputes = disputeRows.map((dispute) => ({ ...dispute, outcome: newestOutcome.get(dispute.id) ?? dispute.outcome }));
  const base = { accounts, negativeItems: items, corrections, disputes: gridDisputes };

  return buildBureauGrid({
    ...base,
    crossBureauFindings: findCrossBureauMismatches(comparableRows).map(crossBureauFindingInput),
    timelineFindings: timelineFindings.map(timelineFindingInput),
    // Entries for items of other reports simply match no row here.
    nextRound,
    deletionCharges: chargeRows.map(({ matchSignals, ...charge }) => ({ ...charge, amountCents: awaitsTypeChoice({ status: charge.status, matchSignals }) ? null : charge.amountCents })),
    suggestedReasonCodes: suggestReasonCodes(base, clientState),
    actorNames: Object.fromEntries(actorRows.map((row) => [row.id, row.name])),
  });
});
