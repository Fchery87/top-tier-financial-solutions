import { randomUUID } from 'crypto';
import { and, asc, desc, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditAccounts, creditReports, deletionCharges, disputes, negativeItems, paymentAuditLog, serviceEngagements } from '@/db/schema';
import type { NegativeItemType } from '@/db/schema';
import { loadFeePlan } from '@/lib/billing-facts';
import { loadLockedPrices } from '@/lib/client-fee-terms-store';
import { classifyDeletion, tradelineIdentity, type MatchRow } from '@/lib/deletion-matching';
import { deletionPriceFor, type FeePrices } from '@/lib/fee-terms';
import { logServerEvent } from '@/lib/server-logger';
import { reportCoversBureau, type SpecificBureau } from '@/lib/tradeline-matching';

export interface DetectionCandidate {
  negativeItemId: string;
  disputeId: string;
  disputeRound: number;
  bureau: SpecificBureau;
  itemType: NegativeItemType;
  baselineReportId: string;
  baseline: MatchRow;
  baselineReportDate: Date | null;
  disputeSentAt: Date | null;
}

export interface DetectionFacts {
  proofReport: { id: string; bureau: string | null; parseStatus: string | null; parserReviewStatus: string | null; reportDate: Date | null };
  proofRows: MatchRow[];
  candidates: DetectionCandidate[];
  existingIdentities: Set<string>;
  prices: FeePrices | null;
  /** Bureaus a newer approved report already covers; this report must not decide them. */
  supersededBureaus: Set<string>;
}

export type PlannedCharge = DetectionCandidate & {
  tradelineIdentity: string;
  status: 'detected' | 'needs_review';
  amountCents: number;
  matchConfidence: number;
  matchSignals: string;
};

export type SkipReason =
  | 'bureau_not_covered' | 'report_not_approved' | 'still_present' | 'already_charged' | 'fee_terms_not_locked'
  | 'proof_report_undated' | 'baseline_undated' | 'dispute_not_sent' | 'proof_not_newer'
  | 'superseded_by_newer_report' | 'baseline_row_not_found' | 'proof_report_not_approved';

export type DetectionSkip = { negativeItemId: string; bureau: SpecificBureau; reason: SkipReason };

export interface DetectionPlan {
  charges: PlannedCharge[];
  skipped: DetectionSkip[];
}

const SPECIFIC: readonly string[] = ['transunion', 'experian', 'equifax'];

function canonicalBureau(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase() ?? '';
  return normalized || null;
}

/** A report can only prove absence on a bureau it covers (see reportCoversBureau). */
export function covers(reportBureau: string | null, bureau: SpecificBureau, rows: MatchRow[]): boolean {
  return reportCoversBureau(reportBureau, bureau, rows);
}

export function planDetection(facts: DetectionFacts): DetectionPlan {
  const plan: DetectionPlan = { charges: [], skipped: [] };
  const approved = facts.proofReport.parseStatus === 'completed' && facts.proofReport.parserReviewStatus === 'approved';
  const seen = new Set(facts.existingIdentities);

  for (const candidate of facts.candidates) {
    const skip = (reason: DetectionPlan['skipped'][number]['reason']) =>
      plan.skipped.push({ negativeItemId: candidate.negativeItemId, bureau: candidate.bureau, reason });

    if (!approved) { skip('report_not_approved'); continue; }
    const proofTime = facts.proofReport.reportDate?.getTime();
    if (proofTime === undefined || Number.isNaN(proofTime)) { skip('proof_report_undated'); continue; }
    if (!covers(facts.proofReport.bureau, candidate.bureau, facts.proofRows)) { skip('bureau_not_covered'); continue; }
    if (facts.supersededBureaus.has(candidate.bureau)) { skip('superseded_by_newer_report'); continue; }
    const baselineTime = candidate.baselineReportDate?.getTime();
    if (baselineTime === undefined || Number.isNaN(baselineTime)) { skip('baseline_undated'); continue; }
    const sentTime = candidate.disputeSentAt?.getTime();
    if (sentTime === undefined || Number.isNaN(sentTime)) { skip('dispute_not_sent'); continue; }
    // The pull must postdate both the report the dispute was filed against and the dispute being sent.
    if (proofTime <= Math.max(baselineTime, sentTime)) { skip('proof_not_newer'); continue; }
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

async function loadCandidates(input: { engagementId: string; proofReportId?: string; disputeId?: string }): Promise<{ candidates: DetectionCandidate[]; skipped: DetectionSkip[] }> {
  const rows = await db
    .select({
      disputeId: disputes.id,
      round: disputes.round,
      bureau: disputes.bureau,
      negativeItemId: negativeItems.id,
      itemType: negativeItems.itemType,
      creditAccountId: negativeItems.creditAccountId,
      sentAt: disputes.sentAt,
      baselineReportId: negativeItems.creditReportId,
    })
    .from(disputes)
    .innerJoin(negativeItems, eq(disputes.negativeItemId, negativeItems.id))
    .where(and(
      eq(disputes.serviceEngagementId, input.engagementId),
      ...(input.disputeId ? [eq(disputes.id, input.disputeId)] : []),
      inArray(disputes.bureau, [...SPECIFIC]),
      inArray(disputes.status, DISPUTE_STATUSES),
      isNotNull(disputes.negativeItemId),
    ))
    .orderBy(asc(disputes.round), asc(disputes.createdAt));

  const accountsByReport = new Map<string, Array<ReturnType<typeof toMatchRow> & { tradelineKey: string | null }>>();
  const reportDates = new Map<string, Date | null>();
  const skipped: DetectionSkip[] = [];
  const candidates: DetectionCandidate[] = [];
  const claimed = new Set<string>();

  for (const row of rows) {
    const bureau = row.bureau as SpecificBureau;
    if (input.proofReportId && row.baselineReportId === input.proofReportId) continue;

    if (!accountsByReport.has(row.baselineReportId)) {
      const accounts = await db.select(ACCOUNT_COLUMNS).from(creditAccounts).where(eq(creditAccounts.creditReportId, row.baselineReportId));
      accountsByReport.set(row.baselineReportId, accounts.map((account) => ({ ...toMatchRow(account), tradelineKey: account.tradelineKey })));
      const [report] = await db
        .select({ reportDate: creditReports.reportDate })
        .from(creditReports)
        .where(eq(creditReports.id, row.baselineReportId))
        .limit(1);
      reportDates.set(row.baselineReportId, report?.reportDate ?? null);
    }

    const accounts = accountsByReport.get(row.baselineReportId) ?? [];
    const linked = row.creditAccountId ? accounts.find((account) => account.id === row.creditAccountId) : undefined;
    const baseline = accounts.find((account) =>
      canonicalBureau(account.bureau) === bureau
      && (account.id === row.creditAccountId || (linked?.tradelineKey && account.tradelineKey === linked.tradelineKey)));
    if (!baseline) {
      logServerEvent({ level: 'warn', event: 'deletion_detection.baseline_row_not_found', resourceType: 'dispute', resourceId: row.disputeId });
      skipped.push({ negativeItemId: row.negativeItemId, bureau, reason: 'baseline_row_not_found' });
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
      baselineReportDate: reportDates.get(row.baselineReportId) ?? null,
      disputeSentAt: row.sentAt ?? null,
    });
  }
  return { candidates, skipped };
}

/** The candidate for one dispute inside one engagement, or null when it is not a checkable disputed tradeline. */
export async function loadDetectionCandidate(disputeId: string, engagementId: string): Promise<DetectionCandidate | null> {
  const { candidates } = await loadCandidates({ engagementId, disputeId });
  return candidates[0] ?? null;
}

/**
 * The newest approved report that covers the bureau, with that bureau's parsed rows.
 * Reads original parsed values only.
 */
export async function loadNewestCoveringReport(
  clientId: string,
  bureau: SpecificBureau,
): Promise<{ id: string; reportDate: Date; rows: MatchRow[] } | null> {
  const reports = await db
    .select({ id: creditReports.id, bureau: creditReports.bureau, reportDate: creditReports.reportDate })
    .from(creditReports)
    .where(and(eq(creditReports.clientId, clientId), eq(creditReports.parseStatus, 'completed'), eq(creditReports.parserReviewStatus, 'approved'), isNotNull(creditReports.reportDate)))
    .orderBy(desc(creditReports.reportDate));
  for (const report of reports) {
    if (!report.reportDate) continue;
    const accounts = await db.select(ACCOUNT_COLUMNS).from(creditAccounts).where(eq(creditAccounts.creditReportId, report.id));
    const rows = accounts.map(toMatchRow);
    if (covers(report.bureau, bureau, rows)) return { id: report.id, reportDate: report.reportDate, rows };
  }
  return null;
}

/** A report's parsed account rows as match rows (original parsed values only). */
export async function loadReportMatchRows(reportId: string): Promise<MatchRow[]> {
  const accounts = await db.select(ACCOUNT_COLUMNS).from(creditAccounts).where(eq(creditAccounts.creditReportId, reportId));
  return accounts.map(toMatchRow);
}

/**
 * The parsed row a charge was detected from: the negative item's account on the baseline report for
 * the charge's bureau, or the same tradeline on that report (as loadCandidates resolves it).
 */
export async function loadBaselineRow(input: { baselineReportId: string; negativeItemId: string; bureau: SpecificBureau }): Promise<MatchRow | null> {
  const [item] = await db
    .select({ creditAccountId: negativeItems.creditAccountId })
    .from(negativeItems)
    .where(eq(negativeItems.id, input.negativeItemId))
    .limit(1);
  if (!item?.creditAccountId) return null;
  const accounts = await db.select(ACCOUNT_COLUMNS).from(creditAccounts).where(eq(creditAccounts.creditReportId, input.baselineReportId));
  const linked = accounts.find((account) => account.id === item.creditAccountId);
  const baseline = accounts.find((account) =>
    canonicalBureau(account.bureau) === input.bureau
    && (account.id === item.creditAccountId || (linked?.tradelineKey && account.tradelineKey === linked.tradelineKey)));
  return baseline ? toMatchRow(baseline) : null;
}

/** Bureaus covered by a later approved report for the client; an older report must not decide those. */
async function loadSupersededBureaus(clientId: string, proof: { id: string; reportDate: Date | null }): Promise<Set<string>> {
  if (!proof.reportDate) return new Set();
  const later = await db
    .select({ id: creditReports.id, reportDate: creditReports.reportDate })
    .from(creditReports)
    .where(and(eq(creditReports.clientId, clientId), eq(creditReports.parseStatus, 'completed'), eq(creditReports.parserReviewStatus, 'approved')));
  const laterIds = later.filter((row) => row.id !== proof.id && row.reportDate && row.reportDate.getTime() > proof.reportDate!.getTime()).map((row) => row.id);
  if (laterIds.length === 0) return new Set();
  const rows = await db.select({ bureau: creditAccounts.bureau }).from(creditAccounts).where(inArray(creditAccounts.creditReportId, laterIds));
  return new Set(rows.map((row) => canonicalBureau(row.bureau)).filter((value): value is string => Boolean(value)));
}

/** A report must still be completed and approved at the moment charges are written. */
export function proofReportAllowsConfirmation(report: { parseStatus: string | null; parserReviewStatus: string | null } | null | undefined): boolean {
  return report?.parseStatus === 'completed' && report.parserReviewStatus === 'approved';
}

type ReadTx = Pick<typeof db, 'select'>;

/** For confirm paths: refuses a report-proven charge whose proof report is no longer approved. */
export async function assertProofReportApproved(
  tx: ReadTx,
  chargeId: string,
): Promise<{ ok: true } | { ok: false; reason: 'charge_not_found' | 'proof_report_not_approved' }> {
  const [charge] = await tx
    .select({ proofKind: deletionCharges.proofKind, proofReportId: deletionCharges.proofReportId })
    .from(deletionCharges)
    .where(eq(deletionCharges.id, chargeId))
    .limit(1);
  if (!charge) return { ok: false, reason: 'charge_not_found' };
  if (charge.proofKind !== 'report_absence') return { ok: true };
  if (!charge.proofReportId) return { ok: false, reason: 'proof_report_not_approved' };
  const [report] = await tx
    .select({ parseStatus: creditReports.parseStatus, parserReviewStatus: creditReports.parserReviewStatus })
    .from(creditReports)
    .where(eq(creditReports.id, charge.proofReportId))
    .limit(1);
  return proofReportAllowsConfirmation(report) ? { ok: true } : { ok: false, reason: 'proof_report_not_approved' };
}

/**
 * Writes the planned charges. The proof report row is locked and re-checked first so a concurrent
 * reject cannot slip between planning and writing; if approval was withdrawn nothing is inserted.
 */
export async function persistDetectionPlan(input: {
  clientId: string;
  engagementId: string;
  proofReportId: string;
  plan: DetectionPlan;
  now: Date;
}): Promise<{ created: number; plan: DetectionPlan }> {
  if (input.plan.charges.length === 0) return { created: 0, plan: input.plan };
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ parseStatus: creditReports.parseStatus, parserReviewStatus: creditReports.parserReviewStatus })
      .from(creditReports)
      .where(eq(creditReports.id, input.proofReportId))
      .for('update')
      .limit(1);
    if (!proofReportAllowsConfirmation(locked)) {
      return {
        created: 0,
        plan: {
          charges: [],
          skipped: [
            ...input.plan.skipped,
            ...input.plan.charges.map((charge) => ({ negativeItemId: charge.negativeItemId, bureau: charge.bureau, reason: 'proof_report_not_approved' as const })),
          ],
        },
      };
    }
    let inserted = 0;
    for (const charge of input.plan.charges) {
      const id = randomUUID();
      const rows = await tx
        .insert(deletionCharges)
        .values({
          id,
          clientId: input.clientId,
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
        clientId: input.clientId,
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
    return { created: inserted, plan: input.plan };
  });
}

export type RunDeletionDetectionResult =
  | { result: 'ran'; created: number; plan: DetectionPlan }
  | { result: 'skipped'; reason: 'not_pay_per_delete' | 'engagement_not_found' | 'report_not_found' };

/**
 * Deletion charges exist only for a Credit Restoration engagement on the pay-per-delete fee model.
 * Pass clientId to also require that the engagement belongs to that client.
 */
export async function assertPayPerDeleteEngagement(
  engagementId: string,
  clientId?: string,
): Promise<{ ok: true; clientId: string } | { ok: false; reason: 'engagement_not_found' | 'not_pay_per_delete' }> {
  const [engagement] = await db
    .select({ id: serviceEngagements.id, clientId: serviceEngagements.clientId, serviceType: serviceEngagements.serviceType })
    .from(serviceEngagements)
    .where(eq(serviceEngagements.id, engagementId))
    .limit(1);
  if (!engagement || (clientId !== undefined && engagement.clientId !== clientId)) return { ok: false, reason: 'engagement_not_found' };
  const feePlan = await loadFeePlan(engagement.clientId);
  if (feePlan?.feeModel !== 'pay_per_delete' || engagement.serviceType !== 'credit_restoration') {
    return { ok: false, reason: 'not_pay_per_delete' };
  }
  return { ok: true, clientId: engagement.clientId };
}

export async function runDeletionDetection(input: { engagementId: string; proofReportId: string; now: Date }): Promise<RunDeletionDetectionResult> {
  const eligible = await assertPayPerDeleteEngagement(input.engagementId);
  if (!eligible.ok) return { result: 'skipped', reason: eligible.reason };
  const engagement = { clientId: eligible.clientId };

  const [report] = await db
    .select({
      id: creditReports.id,
      clientId: creditReports.clientId,
      bureau: creditReports.bureau,
      parseStatus: creditReports.parseStatus,
      parserReviewStatus: creditReports.parserReviewStatus,
      reportDate: creditReports.reportDate,
    })
    .from(creditReports)
    .where(eq(creditReports.id, input.proofReportId))
    .limit(1);
  if (!report || report.clientId !== engagement.clientId) return { result: 'skipped', reason: 'report_not_found' };

  const { candidates, skipped: loaderSkipped } = await loadCandidates({ engagementId: input.engagementId, proofReportId: input.proofReportId });
  const supersededBureaus = await loadSupersededBureaus(engagement.clientId, report);
  const proofAccounts = await db.select(ACCOUNT_COLUMNS).from(creditAccounts).where(eq(creditAccounts.creditReportId, input.proofReportId));
  const existing = await db
    .select({ identity: deletionCharges.tradelineIdentity })
    .from(deletionCharges)
    .where(and(eq(deletionCharges.serviceEngagementId, input.engagementId), ne(deletionCharges.status, 'rejected')));

  const plan = planDetection({
    proofReport: { id: report.id, bureau: report.bureau, parseStatus: report.parseStatus, parserReviewStatus: report.parserReviewStatus, reportDate: report.reportDate },
    proofRows: proofAccounts.map(toMatchRow),
    candidates,
    existingIdentities: new Set(existing.map((row) => row.identity)),
    prices: await loadLockedPrices(input.engagementId),
    supersededBureaus,
  });
  plan.skipped.push(...loaderSkipped);

  const persisted = await persistDetectionPlan({ clientId: engagement.clientId, engagementId: input.engagementId, proofReportId: input.proofReportId, plan, now: input.now });
  return { result: 'ran', created: persisted.created, plan: persisted.plan };
}
