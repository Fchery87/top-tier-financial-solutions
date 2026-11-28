import { randomUUID } from 'crypto';
import { and, asc, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditAccounts, creditReports, deletionCharges, disputes, negativeItems, paymentAuditLog, serviceEngagements } from '@/db/schema';
import type { NegativeItemType } from '@/db/schema';
import { loadFeePlan } from '@/lib/billing-facts';
import { loadLockedPrices } from '@/lib/client-fee-terms-store';
import { classifyDeletion, tradelineIdentity, type MatchRow } from '@/lib/deletion-matching';
import { deletionPriceFor, type FeePrices } from '@/lib/fee-terms';
import { logServerEvent } from '@/lib/server-logger';
import type { SpecificBureau } from '@/lib/tradeline-matching';

export interface DetectionCandidate {
  negativeItemId: string;
  disputeId: string;
  disputeRound: number;
  bureau: SpecificBureau;
  itemType: NegativeItemType;
  baselineReportId: string;
  baseline: MatchRow;
}

export interface DetectionFacts {
  proofReport: { id: string; bureau: string | null; parseStatus: string | null; parserReviewStatus: string | null };
  proofRows: MatchRow[];
  candidates: DetectionCandidate[];
  existingIdentities: Set<string>;
  prices: FeePrices | null;
}

export type PlannedCharge = DetectionCandidate & {
  tradelineIdentity: string;
  status: 'detected' | 'needs_review';
  amountCents: number;
  matchConfidence: number;
  matchSignals: string;
};

export interface DetectionPlan {
  charges: PlannedCharge[];
  skipped: Array<{
    negativeItemId: string;
    bureau: SpecificBureau;
    reason: 'bureau_not_covered' | 'report_not_approved' | 'still_present' | 'already_charged' | 'fee_terms_not_locked';
  }>;
}

const SPECIFIC: readonly string[] = ['transunion', 'experian', 'equifax'];

function canonicalBureau(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase() ?? '';
  return normalized || null;
}

/**
 * A report can only prove absence on a bureau it covers. A single-bureau report covers only that
 * bureau. A combined report covers a bureau only when it parsed at least one row for it, unless it
 * parsed no rows at all. Unknown or missing report bureaus cover nothing.
 */
function covers(reportBureau: string | null, bureau: SpecificBureau, rows: MatchRow[]): boolean {
  const reportScope = canonicalBureau(reportBureau);
  if (!reportScope) return false;
  if (SPECIFIC.includes(reportScope)) return reportScope === bureau;
  if (reportScope !== 'combined') return false;
  if (rows.length === 0) return true;
  return rows.some((row) => canonicalBureau(row.bureau) === bureau);
}

export function planDetection(facts: DetectionFacts): DetectionPlan {
  const plan: DetectionPlan = { charges: [], skipped: [] };
  const approved = facts.proofReport.parseStatus === 'completed' && facts.proofReport.parserReviewStatus === 'approved';
  const seen = new Set(facts.existingIdentities);

  for (const candidate of facts.candidates) {
    const skip = (reason: DetectionPlan['skipped'][number]['reason']) =>
      plan.skipped.push({ negativeItemId: candidate.negativeItemId, bureau: candidate.bureau, reason });

    if (!approved) { skip('report_not_approved'); continue; }
    if (!covers(facts.proofReport.bureau, candidate.bureau, facts.proofRows)) { skip('bureau_not_covered'); continue; }
    if (!facts.prices) { skip('fee_terms_not_locked'); continue; }
    const amountCents = deletionPriceFor(facts.prices, candidate.itemType);
    if (!Number.isInteger(amountCents) || amountCents <= 0) { skip('fee_terms_not_locked'); continue; }

    const { identity, computed } = tradelineIdentity({ bureau: candidate.bureau, row: candidate.baseline, negativeItemId: candidate.negativeItemId });
    if (seen.has(identity)) { skip('already_charged'); continue; }

    // Coverage is established above, so only the rows for this bureau's report are compared.
    const result = classifyDeletion({ baseline: candidate.baseline, bureau: candidate.bureau, newRows: facts.proofRows });
    if (result.kind === 'present') { skip('still_present'); continue; }

    const detected = result.kind === 'gone' && computed;
    plan.charges.push({
      ...candidate,
      tradelineIdentity: identity,
      status: detected ? 'detected' : 'needs_review',
      amountCents,
      matchConfidence: result.confidence,
      matchSignals: JSON.stringify({
        ...result,
        ...(result.kind === 'gone' && !computed ? { reviewReason: 'no_tradeline_identity' } : {}),
        proofReportId: facts.proofReport.id,
        accountNumberCompared: candidate.baseline.accountNumber,
      }),
    });
    seen.add(identity);
  }
  return plan;
}

const LATE_PAYMENT = /(^|[^0-9])(30|60|90|120|150|180)([^0-9]|$)|late|delinquent/i;

/** True when an account row carries a negative mark: collection, charge-off, or a late payment status. */
export function isNegativeAccountRow(row: { accountStatus: string | null; accountType: string | null; paymentStatus: string | null }): boolean {
  const status = row.accountStatus?.trim().toLowerCase() ?? '';
  const type = row.accountType?.trim().toLowerCase() ?? '';
  if (status === 'collection' || status === 'charge_off' || type === 'collection') return true;
  return LATE_PAYMENT.test(row.paymentStatus ?? '');
}

type AccountRow = typeof creditAccounts.$inferSelect;

function toMatchRow(row: Pick<AccountRow, 'id' | 'bureau' | 'creditorName' | 'originalCreditor' | 'accountNumber' | 'accountType' | 'accountStatus' | 'paymentStatus' | 'dateOpened' | 'balance'>): MatchRow {
  return {
    id: row.id,
    bureau: row.bureau,
    creditorName: row.creditorName,
    originalCreditor: row.originalCreditor,
    accountNumber: row.accountNumber,
    accountType: row.accountType,
    accountStatus: row.accountStatus,
    dateOpened: row.dateOpened,
    balance: row.balance,
    isNegative: isNegativeAccountRow(row),
  };
}

const ACCOUNT_COLUMNS = {
  id: creditAccounts.id,
  bureau: creditAccounts.bureau,
  creditorName: creditAccounts.creditorName,
  originalCreditor: creditAccounts.originalCreditor,
  accountNumber: creditAccounts.accountNumber,
  accountType: creditAccounts.accountType,
  accountStatus: creditAccounts.accountStatus,
  paymentStatus: creditAccounts.paymentStatus,
  dateOpened: creditAccounts.dateOpened,
  balance: creditAccounts.balance,
  tradelineKey: creditAccounts.tradelineKey,
};

const DISPUTE_STATUSES = ['sent', 'in_progress', 'responded', 'resolved', 'escalated'];

function reportTime(report: { reportDate: Date | null; createdAt: Date | null }): number | null {
  const value = report.reportDate ?? report.createdAt;
  return value ? value.getTime() : null;
}

async function loadCandidates(input: { engagementId: string; proofReport: { id: string; reportDate: Date | null; createdAt: Date | null } }): Promise<DetectionCandidate[]> {
  const rows = await db
    .select({
      disputeId: disputes.id,
      round: disputes.round,
      bureau: disputes.bureau,
      negativeItemId: negativeItems.id,
      itemType: negativeItems.itemType,
      creditAccountId: negativeItems.creditAccountId,
      baselineReportId: negativeItems.creditReportId,
    })
    .from(disputes)
    .innerJoin(negativeItems, eq(disputes.negativeItemId, negativeItems.id))
    .where(and(
      eq(disputes.serviceEngagementId, input.engagementId),
      inArray(disputes.bureau, [...SPECIFIC]),
      inArray(disputes.status, DISPUTE_STATUSES),
      isNotNull(disputes.negativeItemId),
    ))
    .orderBy(asc(disputes.round), asc(disputes.createdAt));

  const accountsByReport = new Map<string, Array<ReturnType<typeof toMatchRow> & { tradelineKey: string | null }>>();
  const reportTimes = new Map<string, number | null>();
  const candidates: DetectionCandidate[] = [];
  const claimed = new Set<string>();
  const proofTime = reportTime(input.proofReport);

  for (const row of rows) {
    const bureau = row.bureau as SpecificBureau;
    if (row.baselineReportId === input.proofReport.id) continue;

    if (!accountsByReport.has(row.baselineReportId)) {
      const accounts = await db.select(ACCOUNT_COLUMNS).from(creditAccounts).where(eq(creditAccounts.creditReportId, row.baselineReportId));
      accountsByReport.set(row.baselineReportId, accounts.map((account) => ({ ...toMatchRow(account), tradelineKey: account.tradelineKey })));
      const [report] = await db
        .select({ reportDate: creditReports.reportDate, createdAt: creditReports.createdAt })
        .from(creditReports)
        .where(eq(creditReports.id, row.baselineReportId))
        .limit(1);
      reportTimes.set(row.baselineReportId, report ? reportTime(report) : null);
    }

    // The proof report must be strictly newer than the report the dispute was filed against.
    const baselineTime = reportTimes.get(row.baselineReportId) ?? null;
    if (baselineTime === null || proofTime === null || proofTime <= baselineTime) {
      logServerEvent({ level: 'warn', event: 'deletion_detection.proof_not_newer', resourceType: 'dispute', resourceId: row.disputeId });
      continue;
    }

    const accounts = accountsByReport.get(row.baselineReportId) ?? [];
    const linked = row.creditAccountId ? accounts.find((account) => account.id === row.creditAccountId) : undefined;
    const baseline = accounts.find((account) =>
      canonicalBureau(account.bureau) === bureau
      && (account.id === row.creditAccountId || (linked?.tradelineKey && account.tradelineKey === linked.tradelineKey)));
    if (!baseline) {
      logServerEvent({ level: 'warn', event: 'deletion_detection.baseline_row_not_found', resourceType: 'dispute', resourceId: row.disputeId });
      continue;
    }

    // Earliest round wins when two disputes point at the same tradeline on the same bureau.
    const claim = `${bureau}|${baseline.id}`;
    if (claimed.has(claim)) continue;
    claimed.add(claim);

    const { tradelineKey: _tradelineKey, ...matchRow } = baseline;
    void _tradelineKey;
    candidates.push({
      negativeItemId: row.negativeItemId,
      disputeId: row.disputeId,
      disputeRound: row.round ?? 1,
      bureau,
      itemType: row.itemType,
      baselineReportId: row.baselineReportId,
      baseline: matchRow,
    });
  }
  return candidates;
}

export type RunDeletionDetectionResult =
  | { result: 'ran'; created: number; plan: DetectionPlan }
  | { result: 'skipped'; reason: 'not_pay_per_delete' | 'engagement_not_found' | 'report_not_found' };

export async function runDeletionDetection(input: { engagementId: string; proofReportId: string; now: Date }): Promise<RunDeletionDetectionResult> {
  const [engagement] = await db
    .select({ id: serviceEngagements.id, clientId: serviceEngagements.clientId, serviceType: serviceEngagements.serviceType })
    .from(serviceEngagements)
    .where(eq(serviceEngagements.id, input.engagementId))
    .limit(1);
  if (!engagement) return { result: 'skipped', reason: 'engagement_not_found' };

  const feePlan = await loadFeePlan(engagement.clientId);
  if (feePlan?.feeModel !== 'pay_per_delete' || engagement.serviceType !== 'credit_restoration') {
    return { result: 'skipped', reason: 'not_pay_per_delete' };
  }

  const [report] = await db
    .select({
      id: creditReports.id,
      clientId: creditReports.clientId,
      bureau: creditReports.bureau,
      parseStatus: creditReports.parseStatus,
      parserReviewStatus: creditReports.parserReviewStatus,
      reportDate: creditReports.reportDate,
      createdAt: creditReports.createdAt,
    })
    .from(creditReports)
    .where(eq(creditReports.id, input.proofReportId))
    .limit(1);
  if (!report || report.clientId !== engagement.clientId) return { result: 'skipped', reason: 'report_not_found' };

  const candidates = await loadCandidates({ engagementId: input.engagementId, proofReport: report });
  const proofAccounts = await db.select(ACCOUNT_COLUMNS).from(creditAccounts).where(eq(creditAccounts.creditReportId, input.proofReportId));
  const existing = await db
    .select({ identity: deletionCharges.tradelineIdentity })
    .from(deletionCharges)
    .where(and(eq(deletionCharges.serviceEngagementId, input.engagementId), ne(deletionCharges.status, 'rejected')));

  const plan = planDetection({
    proofReport: { id: report.id, bureau: report.bureau, parseStatus: report.parseStatus, parserReviewStatus: report.parserReviewStatus },
    proofRows: proofAccounts.map(toMatchRow),
    candidates,
    existingIdentities: new Set(existing.map((row) => row.identity)),
    prices: await loadLockedPrices(input.engagementId),
  });

  let created = 0;
  if (plan.charges.length > 0) {
    created = await db.transaction(async (tx) => {
      let inserted = 0;
      for (const charge of plan.charges) {
        const id = randomUUID();
        const rows = await tx
          .insert(deletionCharges)
          .values({
            id,
            clientId: engagement.clientId,
            serviceEngagementId: input.engagementId,
            negativeItemId: charge.negativeItemId,
            bureau: charge.bureau,
            tradelineIdentity: charge.tradelineIdentity,
            disputeId: charge.disputeId,
            disputeRound: charge.disputeRound,
            itemType: charge.itemType,
            creditorName: charge.baseline.creditorName,
            accountNumberMasked: charge.baseline.accountNumber,
            amountCents: charge.amountCents,
            status: charge.status,
            proofKind: 'report_absence',
            baselineReportId: charge.baselineReportId,
            proofReportId: input.proofReportId,
            matchConfidence: Math.round(charge.matchConfidence),
            matchSignals: charge.matchSignals,
            detectedAt: input.now,
            createdAt: input.now,
            updatedAt: input.now,
          })
          .onConflictDoNothing()
          .returning({ id: deletionCharges.id });
        if (rows.length === 0) continue;
        inserted += 1;
        await tx.insert(paymentAuditLog).values({
          id: randomUUID(),
          clientId: engagement.clientId,
          action: 'deletion_charge_detected',
          details: JSON.stringify({
            deletion_charge_id: id,
            tradeline_identity: charge.tradelineIdentity,
            status: charge.status,
            amount_cents: charge.amountCents,
          }),
          createdAt: input.now,
        });
      }
      return inserted;
    });
  }
  return { result: 'ran', created, plan };
}
