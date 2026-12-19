import { db } from '@/db/client';
import { 
  creditReports, 
  creditAccounts, 
  negativeItems, 
  creditAnalyses,
  creditScoreHistory,
  consumerProfiles,
  bureauDiscrepancies,
  fcraComplianceItems,
  personalInfoDisputes,
  inquiryDisputes,
  publicRecords,
  tasks,
} from '@/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { getFileFromR2 } from './r2-storage';
import { 
  parsePdfCreditReport, 
  type ParsedCreditData, 
  type ParsedConsumerProfile,
  type ExtendedParsedCreditData,
  type DerogatoryAccount,
} from './parsers/pdf-parser';
import { parseHtmlCreditReport } from './parsers/html-parser';
import {
  isAccountNegative,
  calculateRiskLevel,
  type StandardizedAccount,
} from './parsers/metro2-mapping';
import { buildFcraComplianceStatus, daysUntilExpiration as daysUntilClockExpiration, getObsolescenceClock, getReportingLimitYears } from './fcra-clock';
import { buildCreditAccountDerivedFields } from './credit-account-ingest';
import { getAccountBureaus } from './credit-account-bureau-presence';
import { getNegativeItemPresence } from './credit-negative-item-bureau-presence';
import { buildCrossBureauDiscrepancies, buildTimelineDiscrepancies } from './credit-analysis-discrepancies';
import { loadTimelineFindings } from './item-timeline-loader';
import { collectItemFindings } from './letter-findings';
import { bureauName, type TimelineFinding } from './item-timeline';
import { runPostImportBilling } from './post-import-billing';
import { loadComparableTradelines } from './cross-bureau-loader';
import { normalizeCreditReport } from './credit-report-normalization/normalize-report';
import { requiresNormalizationReview } from './credit-report-normalization/review-gate';
import { logServerEvent } from '@/lib/server-logger';
import { toNegativeItemType } from '@/lib/enum-precheck';
import { onCreditReportImported } from '@/lib/client-requests/hooks';
import { encryptConsumerProfileData, encryptPersonalInfoDisputeData } from '@/lib/db-encryption';
import { buildPiiDiscrepancies } from '@/lib/credit-analysis-pii';
import { buildPublicRecordRows, deriveReportDate, resolveInquiryDisputes, resolvePersonalInfoDisputes } from '@/lib/credit-analysis-persistence';
import { claimReportForProcessing, ReportBusyError } from '@/lib/credit-report-claim';
import { escapeHtml } from '@/lib/safe-html';

function determineParserReviewStatus(params: {
  sourceConfidence?: string;
  accountCompleteness: number[];
  accountCount: number;
  normalizationWarningCount: number;
}): { status: 'needs_review' | 'approved'; reason?: string } {
  if (params.normalizationWarningCount > 0) {
    return { status: 'needs_review', reason: 'Normalization reported unsupported or conflicting bureau data' };
  }
  if (params.sourceConfidence === 'low') {
    return { status: 'needs_review', reason: 'Low source detection confidence' };
  }

  if (params.accountCount === 0 || params.accountCount > 250) {
    return { status: 'needs_review', reason: 'Implausible account count' };
  }

  const lowCompleteness = params.accountCompleteness.filter((score) => score < 50).length;
  if (params.accountCompleteness.length > 0 && lowCompleteness / params.accountCompleteness.length > 0.4) {
    return { status: 'needs_review', reason: 'More than 40% of accounts have low completeness' };
  }

  return { status: 'approved' };
}

// Helper function to check if parsed data has extended bureau info
function isExtendedParsedData(data: ParsedCreditData): data is ExtendedParsedCreditData {
  return 'derogatoryAccounts' in data && Array.isArray((data as ExtendedParsedCreditData).derogatoryAccounts);
}

// Helper to find matching derogatory account by creditor name
function findDerogatoryMatch(
  creditorName: string,
  accountNumber: string | undefined,
  amount: number | undefined,
  derogatoryAccounts: DerogatoryAccount[] | undefined,
): { match?: DerogatoryAccount; confidence: 'high' | 'medium' | 'low' } {
  if (!derogatoryAccounts) return { confidence: 'low' };
  const normalizedName = creditorName.toLowerCase().replace(/[^a-z0-9]/g, '');
  const last4 = accountNumber?.replace(/\D/g, '').slice(-4);

  const scored = derogatoryAccounts.map((da) => {
    const daNormalized = da.creditorName.toLowerCase().replace(/[^a-z0-9]/g, '');
    const daLast4 = da.creditorName.replace(/\D/g, '').slice(-4);
    let score = 0;

    if (last4 && daLast4 && last4 === daLast4) score += 100;
    if (daNormalized === normalizedName) score += 45;
    else if (daNormalized.includes(normalizedName) || normalizedName.includes(daNormalized)) score += 20;

    const itemAmount = amount ?? 0;
    if (itemAmount > 0 && /collection|chargeoff|charge_off|late/i.test(da.uniqueStatus)) {
      score += 5;
    }

    return { da, score };
  }).sort((a, b) => b.score - a.score);

  const best = scored[0];
  if (!best || best.score <= 0) return { confidence: 'low' };
  return { match: best.da, confidence: best.score >= 100 ? 'high' : best.score >= 45 ? 'medium' : 'low' };
}

/** Parses a stored report file the same way analysis does. */
export async function parseStoredCreditReport(report: Pick<typeof creditReports.$inferSelect, 'fileUrl' | 'fileType'>): Promise<ParsedCreditData> {
  const fileBuffer = await getFileFromR2(report.fileUrl);
  if (report.fileType === 'pdf') {
    return parsePdfCreditReport(fileBuffer);
  }
  if (report.fileType === 'html') {
    return parseHtmlCreditReport(fileBuffer.toString('utf-8'));
  }
  // Plain text - try to parse as best we can
  // The text is data, not markup: escape it so it cannot add tags, then let the parser read it back as text.
  return parseHtmlCreditReport(`<pre>${escapeHtml(fileBuffer.toString('utf-8'))}</pre>`);
}

export interface AnalyzeCreditReportOptions {
  /** Staff approved the parse: skip the automatic review gate and run the full pipeline. */
  reviewDecision?: 'approved';
  /** The caller already moved the report to 'processing' (parser review does so in its own transaction). */
  claimed?: boolean;
  /** With claimed: the time the caller claimed at (parse_started_at). Lets a failed first read release that claim. */
  claimedAt?: Date;
}

export async function analyzeCreditReport(reportId: string, options: AnalyzeCreditReportOptions = {}): Promise<void> {
  const readReport = async () => {
    const [row] = await db
      .select()
      .from(creditReports)
      .where(eq(creditReports.id, reportId))
      .limit(1);
    if (!row) throw new Error('Credit report not found');
    return row;
  };

  // Claim the report: only one parse at a time, and a claim older than 30 minutes is presumed dead.
  // A refused new claim happens before the try block, so it leaves the other parse's state untouched.
  // (Claiming a failed or rejected report can also hit the live-file-hash unique index; that error propagates as a 409.)
  // claimedAt is this run's claim time: parse_started_at holds it for as long as this run owns the lock, and the
  // writes that release the lock only match while it still does (a reclaimed stale lock belongs to another run).
  let preloaded: Awaited<ReturnType<typeof readReport>> | undefined;
  let claimedAt: Date;
  if (options.claimed) {
    if (options.claimedAt) {
      // The caller already holds the claim, so even the first read is inside the cleanup below.
      claimedAt = options.claimedAt;
    } else {
      preloaded = await readReport();
      if (!preloaded.parseStartedAt) throw new ReportBusyError();
      claimedAt = preloaded.parseStartedAt;
    }
  } else {
    preloaded = await readReport();
    claimedAt = new Date();
    if (!(await claimReportForProcessing(db, reportId, claimedAt, { reserveFileHash: true }))) throw new ReportBusyError();
  }
  const ownsLock = and(eq(creditReports.id, reportId), eq(creditReports.parseStartedAt, claimedAt));
  const lockLost = () => logServerEvent({ level: 'warn', event: 'parse_lock_lost', resourceType: 'credit_report', resourceId: reportId });

  try {
    const report = preloaded ?? await readReport();
    // Clear existing parsed data for re-analysis.
    // Compliance items must be removed before their negative items: the FK nulls on
    // delete, which would orphan them. Scope to this report only — deleting by clientId
    // would wipe compliance items derived from the client's other reports.
    await db.delete(fcraComplianceItems).where(
      inArray(
        fcraComplianceItems.negativeItemId,
        db.select({ id: negativeItems.id }).from(negativeItems).where(eq(negativeItems.creditReportId, reportId))
      )
    );
    // Sweep rows orphaned before this scoping existed (negativeItemId already nulled)
    await db.delete(fcraComplianceItems).where(
      and(eq(fcraComplianceItems.clientId, report.clientId), isNull(fcraComplianceItems.negativeItemId))
    );
    await db.delete(negativeItems).where(eq(negativeItems.creditReportId, reportId));
    await db.delete(creditAccounts).where(eq(creditAccounts.creditReportId, reportId));
    await db.delete(consumerProfiles).where(eq(consumerProfiles.creditReportId, reportId));
    await db.delete(personalInfoDisputes).where(eq(personalInfoDisputes.creditReportId, reportId));
    await db.delete(inquiryDisputes).where(eq(inquiryDisputes.creditReportId, reportId));
    await db.delete(publicRecords).where(eq(publicRecords.creditReportId, reportId));
    // The analysis row exists only once ingestion fully completed: a re-parse that stops for review must not leave
    // the previous one behind, or parser review would read the report as already ingested.
    await db.delete(creditAnalyses).where(eq(creditAnalyses.creditReportId, reportId));

    const parsedData = await parseStoredCreditReport(report);

    // Billing and comparison windows read report_date, so fill it from the report itself when staff left it blank.
    if (!report.reportDate) {
      const derivedReportDate = deriveReportDate(parsedData, report.bureau);
      if (derivedReportDate) {
        await db.update(creditReports).set({ reportDate: derivedReportDate }).where(eq(creditReports.id, reportId));
        report.reportDate = derivedReportDate;
      }
    }

    const normalization = normalizeCreditReport({
      parsed: parsedData,
      source: parsedData.detectedSource ?? {
        source: 'unknown',
        confidence: 'low',
        signatures: [],
      },
    });
    if (requiresNormalizationReview(normalization.warnings)) {
      logServerEvent({ level: 'warn', event: 'server.lib.credit.analysis.normalization.warn' });
    }

    const now = new Date();

    // Store consumer profile if available
    if (parsedData.consumerProfile) {
      await saveConsumerProfile(report.clientId, reportId, report.bureau, parsedData.consumerProfile);
    }

    // Store parsed accounts with completeness scoring
    const storedAccountIds: string[] = [];
    const accountIdMap = new Map<string, string>(); // Map creditor+account# to accountId
    const completenessScores: number[] = [];
    
    for (const { account } of normalization.accounts) {
      const accountStatus = account.accountStatus as StandardizedAccount['accountStatus'] | undefined;
      const paymentStatus = account.paymentStatus as StandardizedAccount['paymentStatus'] | undefined;
      const accountCategory = account.accountType as StandardizedAccount['accountCategory'] | undefined;

      const { completenessScore, missingFields, remarks } = buildCreditAccountDerivedFields({
        creditorName: account.creditorName,
        accountNumber: account.accountNumber,
        accountType: account.accountType,
        accountStatus: account.accountStatus,
        balance: account.balance,
        creditLimit: account.creditLimit,
        highCredit: account.highCredit,
        dateOpened: account.dateOpened,
        dateReported: account.dateReported,
        paymentStatus: account.paymentStatus,
        remarks: account.remarks,
      });

      completenessScores.push(completenessScore);

      // Re-calculate negative status and risk using metro2 functions
      const isNegativeCalc = isAccountNegative({
        accountStatus,
        paymentStatus,
        pastDueAmount: account.pastDueAmount,
      });
      const riskLevelCalc = calculateRiskLevel({
        accountStatus,
        paymentStatus,
        accountCategory,
      });

      // One stored row per bureau's view of the account (ADR 0005).
      for (const bureau of getAccountBureaus(account, report.bureau)) {
        const evidence = bureau ? account.bureauEvidence?.[bureau] : undefined;
        const accountNumber = evidence?.accountNumber ?? account.accountNumber;
        const accountId = randomUUID();
        storedAccountIds.push(accountId);
        accountIdMap.set(`${account.creditorName}|${accountNumber || ''}`.toLowerCase(), accountId);

        await db.insert(creditAccounts).values({
          id: accountId,
          creditReportId: reportId,
          clientId: report.clientId,
          creditorName: account.creditorName,
          accountNumber,
          accountType: evidence?.accountType ?? account.accountType,
          accountStatus: account.accountStatus,
          balance: evidence?.balance ?? account.balance,
          creditLimit: evidence?.creditLimit ?? account.creditLimit,
          highCredit: evidence?.highCredit ?? account.highCredit,
          monthlyPayment: evidence?.monthlyPayment ?? account.monthlyPayment,
          pastDueAmount: evidence?.pastDueAmount ?? account.pastDueAmount,
          paymentStatus: account.paymentStatus,
          dateOpened: evidence?.dateOpened ?? account.dateOpened,
          dateReported: evidence?.dateReported ?? account.dateReported,
          bureau,
          tradelineKey: account.tradelineGroup ? `${reportId}:${account.tradelineGroup}` : null,
          originalCreditor: account.originalCreditor,
          dateOfFirstDelinquency: account.dateOfFirstDelinquency,
          bureauStatedRemovalDate: account.bureauStatedRemovalDate,
          dateOfLastPayment: account.dateOfLastPayment,
          dateOfLastActivity: account.dateOfLastActivity,
          isNegative: isNegativeCalc,
          riskLevel: riskLevelCalc,
          completenessScore,
          missingFields,
          paymentHistoryGrid: account.paymentHistoryGrid ? JSON.stringify(account.paymentHistoryGrid) : null,
          remarks,
          createdAt: new Date(),
        });
      }
    }

    const parserReview = options.reviewDecision === 'approved' ? { status: 'approved' as const } : determineParserReviewStatus({
      sourceConfidence: parsedData.detectedSource?.confidence,
      accountCompleteness: completenessScores,
      accountCount: parsedData.accounts.length,
      normalizationWarningCount: normalization.warnings.length,
    });

    if (parserReview.status === 'needs_review') {
      const held = await db
        .update(creditReports)
        .set({
          parseStatus: 'completed',
          parseStartedAt: null, // releases the parse lock
          parserReviewStatus: 'needs_review',
          parserConfidence: parsedData.detectedSource?.confidence === 'high' ? 90 : parsedData.detectedSource?.confidence === 'medium' ? 60 : 30,
          parsedAt: now,
          rawData: JSON.stringify({
            scores: parsedData.scores,
            summary: parsedData.summary,
            accountCount: parsedData.accounts.length,
            negativeItemCount: parsedData.negativeItems.length,
            parserReviewReason: parserReview.reason,
          }),
        })
        .where(ownsLock)
        .returning({ id: creditReports.id });
      if (held.length === 0) {
        lockLost();
        return;
      }

      // The report is imported even while its parse waits for review; the hook never throws.
      await onCreditReportImported(report.clientId, report.serviceEngagementId ?? null, now);
      return;
    }

    // Store negative items and calculate FCRA compliance
    // CRITICAL FIX: Link negative items to their corresponding credit accounts
    // ENHANCEMENT: Extract per-bureau presence data from ExtendedParsedCreditData
    const extendedData = isExtendedParsedData(parsedData) ? parsedData : undefined;
    const derogatoryAccounts = extendedData ? extendedData.derogatoryAccounts : undefined;
    // Both providers persist these: SmartCredit returns plain parsed data, so its lists come from its inquiries and profile.
    const personalInfoDisputesList = resolvePersonalInfoDisputes(parsedData);
    const inquiryDisputesList = resolveInquiryDisputes(parsedData);
    const publicRecordRows = buildPublicRecordRows(parsedData.publicRecords, { clientId: report.clientId, reportId, reportBureau: report.bureau, now });
    
    // Persist personal info disputes (names, DOB, addresses, employers)
    if (personalInfoDisputesList.length > 0) {
      for (const item of personalInfoDisputesList) {
        await db.insert(personalInfoDisputes).values(encryptPersonalInfoDisputeData({
          id: randomUUID(),
          clientId: report.clientId,
          creditReportId: reportId,
          bureau: item.bureau,
          type: item.type,
          value: item.value,
          createdAt: new Date(),
        }));
      }
    }

    // Persist inquiry disputes with FCRA limit flag
    if (inquiryDisputesList.length > 0) {
      for (const inq of inquiryDisputesList) {
        await db.insert(inquiryDisputes).values({
          id: randomUUID(),
          clientId: report.clientId,
          creditReportId: reportId,
          creditorName: inq.creditorName,
          bureau: inq.bureau,
          inquiryDate: inq.inquiryDate,
          inquiryType: inq.inquiryType,
          isPastFcraLimit: inq.isPastFcraLimit,
          daysSinceInquiry: inq.daysSinceInquiry,
          createdAt: new Date(),
        });
      }
    }
    
    if (publicRecordRows.length > 0) {
      await db.insert(publicRecords).values(publicRecordRows);
    }

    const negativeItemDedup = new Set<string>();

    for (const { item } of normalization.negativeItems) {
      const negativeItemId = randomUUID();
      
      // Try to find matching credit account by creditor name
      // Some negative items (like collections) might not have exact account number matches
      let matchedAccountId: string | null = null;
      
      // First try exact match with account number if available
      if (item.accountNumber) {
        const lookupKey = `${item.creditorName}|${item.accountNumber}`.toLowerCase();
        matchedAccountId = accountIdMap.get(lookupKey) || null;
      }
      
      // If no match and no account number, try fuzzy match by creditor name only
      if (!matchedAccountId) {
        const creditorLower = item.creditorName.toLowerCase();
        for (const [key, accountId] of accountIdMap.entries()) {
          if (key.startsWith(creditorLower + '|')) {
            matchedAccountId = accountId;
            break;
          }
        }
      }
      
      // Find matching derogatory account for per-bureau data
      const derogatoryMatchResult = findDerogatoryMatch(item.creditorName, item.accountNumber, item.amount, derogatoryAccounts);
      const derogatoryMatch = derogatoryMatchResult.match;
      const matchedAccount = matchedAccountId
        ? parsedData.accounts.find(account => accountIdMap.get(`${account.creditorName}|${account.accountNumber || ''}`.toLowerCase()) === matchedAccountId)
        : undefined;
      const {
        onTransunion,
        onExperian,
        onEquifax,
        transunionDate,
        experianDate,
        equifaxDate,
        transunionStatus,
        experianStatus,
        equifaxStatus,
      } = getNegativeItemPresence({
        item,
        reportBureau: report.bureau,
        derogatoryMatch,
        matchedAccount,
      });

      // Deduplication: key by creditor + bureau + itemType + accountNumber
      const buildDedupKey = (bureauKey: string) => `${(item.creditorName || '').toLowerCase()}|${bureauKey}|${item.itemType}|${item.accountNumber || ''}`;
      const bureauKeys: string[] = [];
      if (onTransunion) bureauKeys.push('transunion');
      if (onExperian) bureauKeys.push('experian');
      if (onEquifax) bureauKeys.push('equifax');
      if (bureauKeys.length === 0) {
        bureauKeys.push(item.bureau?.toLowerCase() || 'combined');
      }

      if (bureauKeys.some(key => negativeItemDedup.has(buildDedupKey(key)))) {
        continue; // Skip duplicate insert for the same bureau grouping
      }
      bureauKeys.forEach(key => negativeItemDedup.add(buildDedupKey(key)));
      
      await db.insert(negativeItems).values({
        id: negativeItemId,
        creditReportId: reportId,
        clientId: report.clientId,
        creditAccountId: matchedAccountId, // CRITICAL: Link to credit account for Metro 2 data
        itemType: toNegativeItemType(item.itemType),
        creditorName: item.creditorName,
        originalCreditor: item.originalCreditor,
        amount: item.amount,
        dateReported: item.dateReported,
        dateOfLastActivity: item.dateOfLastActivity, // Add this field for DOFD analysis
        dateOfFirstDelinquency: item.dateOfFirstDelinquency,
        bureauStatedRemovalDate: item.bureauStatedRemovalDate,
        bureau: report.bureau, // Legacy field for backward compatibility
        // Per-bureau presence fields
        onTransunion,
        onExperian,
        onEquifax,
        transunionDate,
        experianDate,
        equifaxDate,
        transunionStatus,
        experianStatus,
        equifaxStatus,
        riskSeverity: item.riskSeverity,
        recommendedAction: getRecommendedAction(item),
        notes: JSON.stringify({ matchConfidence: derogatoryMatchResult.confidence }),
        createdAt: new Date(),
      });
      
      // Calculate and store FCRA compliance for this item
      await saveFcraComplianceItem(
        report.clientId,
        negativeItemId,
        item,
        report.bureau
      );
    }
    
    // The loaders behind cross-bureau and timeline findings read completed reports only, so the report
    // must be visible as completed before detection runs. A failure from here on still marks it failed (catch below).
    await db
      .update(creditReports)
      .set({ parseStatus: 'completed' })
      .where(eq(creditReports.id, reportId));

    // Run cross-bureau discrepancy detection for this report pull only
    await detectBureauDiscrepancies(report.clientId, reportId);

    // Create or update analysis
    const analysisId = randomUUID();
    const analysisValues = {
      id: analysisId,
      clientId: report.clientId,
      creditReportId: reportId,
      scoreTransunion: parsedData.scores.transunion,
      scoreExperian: parsedData.scores.experian,
      scoreEquifax: parsedData.scores.equifax,
      totalAccounts: parsedData.summary.totalAccounts,
      openAccounts: parsedData.summary.openAccounts,
      closedAccounts: parsedData.summary.closedAccounts,
      totalDebt: parsedData.summary.totalDebt,
      totalCreditLimit: parsedData.summary.totalCreditLimit,
      utilizationPercent: parsedData.summary.utilizationPercent,
      derogatoryCount: parsedData.negativeItems.filter(i => i.itemType !== 'late_payment').length,
      collectionsCount: parsedData.negativeItems.filter(i => i.itemType === 'collection').length,
      latePaymentCount: parsedData.negativeItems.filter(i => i.itemType === 'late_payment').length,
      inquiryCount: parsedData.inquiries.length,
      analysisSummary: JSON.stringify({
        scores: parsedData.scores,
        accountBreakdown: {
          total: parsedData.summary.totalAccounts,
          open: parsedData.summary.openAccounts,
          closed: parsedData.summary.closedAccounts,
        },
        debtSummary: {
          totalDebt: parsedData.summary.totalDebt,
          totalCreditLimit: parsedData.summary.totalCreditLimit,
          utilization: parsedData.summary.utilizationPercent,
        },
      }),
      recommendations: JSON.stringify(generateRecommendations(parsedData)),
      createdAt: now,
      updatedAt: now,
    };
    // One analysis per report: a re-parse updates it in place instead of adding a second row.
    const { id: _id, createdAt: _createdAt, ...analysisUpdate } = analysisValues;
    await db.insert(creditAnalyses).values(analysisValues).onConflictDoUpdate({
      target: creditAnalyses.creditReportId,
      targetWhere: sql`${creditAnalyses.creditReportId} is not null`,
      set: analysisUpdate,
    });

    // Save score history for timeline tracking
    const validScores = [parsedData.scores.transunion, parsedData.scores.experian, parsedData.scores.equifax]
      .filter((s): s is number => s !== null && s !== undefined);
    const averageScore = validScores.length > 0 
      ? Math.round(validScores.reduce((a, b) => a + b, 0) / validScores.length)
      : null;

    await db.insert(creditScoreHistory).values({
      id: randomUUID(),
      clientId: report.clientId,
      creditReportId: reportId,
      scoreTransunion: parsedData.scores.transunion,
      scoreExperian: parsedData.scores.experian,
      scoreEquifax: parsedData.scores.equifax,
      averageScore,
      source: 'credit_report',
      recordedAt: now,
      createdAt: now,
    });

    // Update report status
    const finished = await db
      .update(creditReports)
      .set({
        parseStatus: 'completed',
        // The lock is kept (released below, after billing): deletion and a re-parse stay shut out until billing has
        // read this report, so billing never meets a deleted or half-rebuilt one.
        parserReviewStatus: 'approved',
        parserConfidence: parsedData.detectedSource?.confidence === 'high' ? 90 : parsedData.detectedSource?.confidence === 'medium' ? 60 : 30,
        parsedAt: now,
        rawData: JSON.stringify({
          scores: parsedData.scores,
          summary: parsedData.summary,
          accountCount: parsedData.accounts.length,
          negativeItemCount: parsedData.negativeItems.length,
        }),
      })
      .where(ownsLock)
      .returning({ id: creditReports.id });
    if (finished.length === 0) {
      // Another run reclaimed this report's stale lock: it owns the final status and the billing, not this one.
      lockLost();
      return;
    }
    // Closes re-import requests opened before this report; never throws.
    await onCreditReportImported(report.clientId, report.serviceEngagementId ?? null, now);

    // Never throws, so billing cannot change the import result.
    await runPostImportBilling({ reportId, now: new Date() });

    // Billing is done: release the lock, only while it still holds this run's claim time.
    try {
      await db.update(creditReports).set({ parseStartedAt: null }).where(ownsLock);
    } catch (releaseError) {
      // The import already succeeded; an unreleased lock expires on its own after 30 minutes.
      logServerEvent({ level: 'error', event: 'parse_lock_release_failed', resourceType: 'credit_report', resourceId: reportId, error: releaseError });
    }

  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.lib.credit.analysis.error', error: error });
    
    // Update status to failed
    const failed = await db
      .update(creditReports)
      .set({
        parseStatus: 'failed',
        parseStartedAt: null, // releases the parse lock
        parseError: error instanceof Error ? error.message : 'Unknown error',
      })
      .where(ownsLock)
      .returning({ id: creditReports.id });
    if (failed.length === 0) lockLost(); // another run owns the report now; its state is left alone

    throw error;
  }
}

function getRecommendedAction(item: { itemType: string; riskSeverity: string }): string {
  switch (item.itemType) {
    case 'collection':
      return item.riskSeverity === 'severe' ? 'pay_for_delete' : 'dispute';
    case 'charge_off':
      return 'dispute';
    case 'late_payment':
      return 'goodwill_letter';
    case 'bankruptcy':
    case 'foreclosure':
      return 'wait';
    default:
      return 'dispute';
  }
}

function generateRecommendations(data: ParsedCreditData): string[] {
  const recommendations: string[] = [];
  
  // Score-based recommendations
  const validScores = [data.scores.transunion, data.scores.experian, data.scores.equifax]
    .filter((s): s is number => s !== null && s !== undefined);
  const avgScore = validScores.length > 0 
    ? validScores.reduce((a, b) => a + b, 0) / validScores.length 
    : 0;
  
  if (avgScore && avgScore < 650) {
    recommendations.push('Your credit scores are in the fair to poor range. Focus on addressing negative items and reducing utilization.');
  }
  
  // Utilization recommendations
  if (data.summary.utilizationPercent > 50) {
    recommendations.push(`Your credit utilization is ${data.summary.utilizationPercent}%. Aim to reduce this below 30% for optimal credit score impact.`);
  } else if (data.summary.utilizationPercent > 30) {
    recommendations.push(`Your credit utilization is ${data.summary.utilizationPercent}%. Consider paying down balances to get below 30%.`);
  }
  
  // Collection recommendations
  const collections = data.negativeItems.filter(i => i.itemType === 'collection');
  if (collections.length > 0) {
    recommendations.push(`You have ${collections.length} collection account(s). Consider disputing inaccuracies or negotiating pay-for-delete agreements.`);
  }
  
  // Late payment recommendations
  const latePayments = data.negativeItems.filter(i => i.itemType === 'late_payment');
  if (latePayments.length > 0) {
    recommendations.push(`You have ${latePayments.length} late payment(s) on record. Consider sending goodwill letters to creditors for removal.`);
  }
  
  // Charge-off recommendations
  const chargeOffs = data.negativeItems.filter(i => i.itemType === 'charge_off');
  if (chargeOffs.length > 0) {
    recommendations.push(`You have ${chargeOffs.length} charge-off(s). Dispute any inaccuracies and consider settling remaining balances.`);
  }
  
  // Inquiry recommendations
  if (data.inquiries.length > 5) {
    recommendations.push(`You have ${data.inquiries.length} recent inquiries. Avoid applying for new credit for the next 6-12 months.`);
  }
  
  // Positive recommendations
  if (data.summary.openAccounts < 3) {
    recommendations.push('Consider opening a secured credit card or credit-builder loan to add positive trade lines.');
  }
  
  if (recommendations.length === 0) {
    recommendations.push('Your credit profile looks healthy. Continue making on-time payments and keeping utilization low.');
  }
  
  return recommendations;
}

// ============================================
// CONSUMER PROFILE MANAGEMENT
// ============================================

async function saveConsumerProfile(
  clientId: string,
  creditReportId: string,
  bureau: string | null,
  profile: ParsedConsumerProfile
): Promise<void> {
  // Save each name variation
  for (const name of profile.names) {
    await db.insert(consumerProfiles).values(encryptConsumerProfileData({
      id: randomUUID(),
      clientId,
      creditReportId,
      bureau: name.bureau || bureau,
      firstName: name.firstName,
      middleName: name.middleName,
      lastName: name.lastName,
      suffix: name.suffix,
      ssnLast4: profile.ssnLast4,
      dateOfBirth: profile.dateOfBirth,
      createdAt: new Date(),
    }));
  }
  
  // Save addresses
  for (const address of profile.addresses) {
    await db.insert(consumerProfiles).values(encryptConsumerProfileData({
      id: randomUUID(),
      clientId,
      creditReportId,
      bureau: address.bureau || bureau,
      addressStreet: address.street,
      addressCity: address.city,
      addressState: address.state,
      addressZip: address.zipCode,
      addressType: address.addressType,
      ssnLast4: profile.ssnLast4,
      dateOfBirth: profile.dateOfBirth,
      createdAt: new Date(),
    }));
  }
  
  // Save employers
  for (const employer of profile.employers) {
    await db.insert(consumerProfiles).values(encryptConsumerProfileData({
      id: randomUUID(),
      clientId,
      creditReportId,
      bureau: employer.bureau || bureau,
      employer: employer.name,
      ssnLast4: profile.ssnLast4,
      dateOfBirth: profile.dateOfBirth,
      createdAt: new Date(),
    }));
  }
}

// ============================================
// FCRA COMPLIANCE CHECKING
// ============================================

async function saveFcraComplianceItem(
  clientId: string,
  negativeItemId: string,
  item: {
    itemType: string;
    creditorName: string;
    dateReported?: Date;
    dateOfLastActivity?: Date;
    dateOfFirstDelinquency?: Date;
    bureauStatedRemovalDate?: Date;
  },
  bureau: string | null
): Promise<void> {
  const obsolescenceClock = getObsolescenceClock({
    itemType: item.itemType,
    bureauStatedRemovalDate: item.bureauStatedRemovalDate,
    dateOfFirstDelinquency: item.dateOfFirstDelinquency,
    dateOfLastActivity: item.dateOfLastActivity,
    dateReported: item.dateReported,
  });
  const reportingLimitYears = getReportingLimitYears(item.itemType);
  const fcraExpirationDate = obsolescenceClock?.expiresOn ?? null;
  const daysUntilExpiration = obsolescenceClock ? daysUntilClockExpiration(obsolescenceClock) : null;

  const complianceStatus = buildFcraComplianceStatus({
    confidence: obsolescenceClock?.confidence ?? null,
    reportingLimitYears,
    daysUntilExpiration,
  });
  
  await db.insert(fcraComplianceItems).values({
    id: randomUUID(),
    clientId,
    negativeItemId,
    itemType: item.itemType,
    creditorName: item.creditorName,
    dateOfFirstDelinquency: item.dateOfFirstDelinquency ?? null,
    dofdConfidence: obsolescenceClock?.confidence ?? null,
    fcraExpirationDate,
    reportingLimitYears,
    daysUntilExpiration,
    isPastLimit: complianceStatus.isPastLimit,
    bureau,
    disputeStatus: complianceStatus.disputeStatus,
    notes: complianceStatus.notes,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

// ============================================
// CROSS-BUREAU DISCREPANCY DETECTION
// ============================================

async function detectBureauDiscrepancies(clientId: string, creditReportId: string): Promise<void> {
  const comparableAccounts = await loadComparableTradelines(clientId, creditReportId);

  const allProfiles = await db
    .select()
    .from(consumerProfiles)
    .where(and(eq(consumerProfiles.clientId, clientId), eq(consumerProfiles.creditReportId, creditReportId)));

  // Clear existing discrepancies for this report before writing the latest pull snapshot.
  await db.delete(bureauDiscrepancies).where(eq(bureauDiscrepancies.creditReportId, creditReportId));

  const timelineFindings = await loadTimelineFindings(clientId, creditReportId);
  const accountDiscrepancies = [
    ...buildCrossBureauDiscrepancies(clientId, creditReportId, comparableAccounts),
    ...buildTimelineDiscrepancies(clientId, creditReportId, timelineFindings),
  ];
  if (accountDiscrepancies.length > 0) {
    await db.insert(bureauDiscrepancies).values(accountDiscrepancies);
  }
  await createReinsertionWorkItems(clientId, timelineFindings);
  await createHeldFindingWorkItems(clientId, creditReportId);

  await detectPiiDiscrepancies(clientId, creditReportId, allProfiles);
}

/** An item whose only Findings are interpretive waits for staff review before any letter cites it. */
async function createHeldFindingWorkItems(clientId: string, creditReportId: string): Promise<void> {
  const items = await db
    .select({ id: negativeItems.id, creditorName: negativeItems.creditorName })
    .from(negativeItems)
    .where(eq(negativeItems.creditReportId, creditReportId));
  const findings = await collectItemFindings(clientId, items.map(item => item.id));
  for (const item of items) {
    const mine = findings.filter(finding => finding.itemId === item.id);
    if (mine.length === 0 || mine.some(finding => finding.tier === 'objective')) continue;
    const pending = mine.filter(finding => finding.review === null);
    if (pending.length === 0) continue;
    const title = `Review held findings: ${item.creditorName}`;
    const [existing] = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.clientId, clientId), eq(tasks.title, title), eq(tasks.status, 'todo')))
      .limit(1);
    if (existing) continue;
    await db.insert(tasks).values({
      id: randomUUID(),
      clientId,
      title,
      description: `${item.creditorName} has ${pending.length} interpretive ${pending.length === 1 ? 'finding' : 'findings'} and no objective one. Approve or drop each in the client's Disputes tab under Held Findings before generating a letter for it.`,
      priority: 'medium',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
}

/** A Reinsertion needs staff to ask the client whether the bureau's written notice arrived. */
async function createReinsertionWorkItems(clientId: string, findings: TimelineFinding[]): Promise<void> {
  for (const finding of findings.filter(item => item.kind === 'reinserted')) {
    const title = `Reinsertion on ${bureauName(finding.bureau)}: ${finding.creditorName}`;
    const [existing] = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.clientId, clientId), eq(tasks.title, title)))
      .limit(1);
    if (existing) continue;
    await db.insert(tasks).values({
      id: randomUUID(),
      clientId,
      title,
      description: `${finding.creditorName} was deleted from ${bureauName(finding.bureau)} and has reappeared. Ask the client whether they received a written reinsertion notice within five business days (FCRA Section 611(a)(5)(B)). The next letter asks the bureau for the furnisher's certification and a copy of the notice.`,
      priority: 'high',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
}

/** Compares decrypted consumer profile names and addresses across bureaus; writes masked rows only. */
async function detectPiiDiscrepancies(
  clientId: string,
  creditReportId: string,
  profiles: Parameters<typeof buildPiiDiscrepancies>[2],
): Promise<void> {
  const rows = buildPiiDiscrepancies(clientId, creditReportId, profiles);
  if (rows.length > 0) {
    await db.insert(bureauDiscrepancies).values(rows);
  }
}
