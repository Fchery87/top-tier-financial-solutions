import { db } from '@/db/client';
import { 
  creditReports, 
  negativeItems, 
  creditAnalyses,
  creditScoreHistory,
  consumerProfiles,
  bureauDiscrepancies,
  fcraComplianceItems,
  publicRecords,
  tasks,
} from '@/db/schema';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { assertReplaceable, beginReparse, ReparseConflict } from '@/lib/report-reparse';
import { randomUUID } from 'crypto';
import { getFileFromR2 } from './r2-storage';
import { 
  parsePdfCreditReport, 
  type ParsedCreditData, 
  type ParsedConsumerProfile,
  type ExtendedParsedCreditData,
  type DerogatoryAccount,
  type ParsedNegativeItem,
} from './parsers/pdf-parser';
import { parseHtmlCreditReport } from './parsers/html-parser';
import { hasDedicatedParser, isConfidentAnnualDisclosure } from './parsers/detect-source';
import { PdfTooLargeError, ScannedPdfError } from './parsers/pdf-text';
import { assertPlainReportText, EncryptedReportTextError } from './parsers/plain-report-text';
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
import { finishPendingBilling, retryBillingWaitingOn } from './billing-retry';
import { loadComparableTradelines } from './cross-bureau-loader';
import { normalizeCreditReport } from './credit-report-normalization/normalize-report';
import { requiresNormalizationReview } from './credit-report-normalization/review-gate';
import { logServerEvent } from '@/lib/server-logger';
import { recordAdminActivity } from '@/lib/admin-activity';
import { extendDisputesForAnnualReport } from '@/lib/disputes/annual-disclosure';
import { toNegativeItemType } from '@/lib/enum-precheck';
import { onCreditReportImported } from '@/lib/client-requests/hooks';
import { encryptBureauDiscrepancyData, encryptConsumerProfileData, encryptFcraCreditorName } from '@/lib/db-encryption';
import { buildPiiDiscrepancies } from '@/lib/credit-analysis-pii';
import { buildPublicRecordRows, deriveReportDate, resolveInquiryDisputes, resolvePersonalInfoDisputes } from '@/lib/credit-analysis-persistence';
import { BILLING_PENDING, claimReportForProcessing, releaseReportClaim, ReportBusyError, ReportNotFoundError } from '@/lib/credit-report-claim';
import { escapeHtml } from '@/lib/safe-html';

function determineParserReviewStatus(params: {
  source?: string;
  sourceConfidence?: string;
  signatures?: string[];
  accountCompleteness: number[];
  accountCount: number;
  normalizationWarningCount: number;
}): { status: 'needs_review' | 'approved'; reason?: string } {
  if (params.normalizationWarningCount > 0) {
    return { status: 'needs_review', reason: 'Normalization reported unsupported or conflicting bureau data' };
  }
  if (params.sourceConfidence === 'low') {
    // A parser lowers confidence when status rows could not be matched to bureaus: say so, the held accounts look clean.
    if (params.signatures?.some((signature) => signature.endsWith(':misaligned-rows'))) {
      return { status: 'needs_review', reason: 'Status rows could not be matched to bureaus; check account statuses' };
    }
    return { status: 'needs_review', reason: 'Low source detection confidence' };
  }
  // Only IdentityIQ and SmartCredit have tested parsers; anything else was read by the generic reader.
  if (!hasDedicatedParser(params.source)) {
    return { status: 'needs_review', reason: 'No dedicated parser for this report format' };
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

/**
 * Bureaus of one tradeline share a stored row only when they agree on type and the effective FCRA clock (ADR 0003):
 * the clock falls back to last activity and date reported, which can differ per bureau.
 */
function tradelineGroupKey(item: ParsedNegativeItem): string {
  const clock = getObsolescenceClock({
    itemType: item.itemType,
    bureauStatedRemovalDate: item.bureauStatedRemovalDate,
    dateOfFirstDelinquency: item.dateOfFirstDelinquency,
    dateOfLastActivity: item.dateOfLastActivity,
    dateReported: item.dateReported,
  });
  // A report-date clock never decides a violation and differs by days per bureau, so it must not split a tradeline.
  const decisive = clock && clock.confidence !== 'date_reported';
  return `tl:${item.tradelineGroup}|${item.itemType}|${clock ? (decisive ? clock.confidence : 'date_reported') : 'none'}|${decisive ? clock.expiresOn.toISOString() : ''}`;
}

/** The key a stored negative item is deduplicated on. Grouped items ignore the bureau; ungrouped ones keep it. */
function negativeItemDedupKey(item: ParsedNegativeItem, bureauKey: string): string {
  return item.tradelineGroup
    ? tradelineGroupKey(item)
    : `${(item.creditorName || '').toLowerCase()}|${bureauKey}|${item.itemType}|${item.accountNumber || ''}`;
}

/** One item per stored unit, so counts match what persistence stores rather than what each bureau printed. */
function dedupeNegativeItems(items: ParsedNegativeItem[]): ParsedNegativeItem[] {
  const seen = new Set<string>();
  return items.filter(item => {
    const key = negativeItemDedupKey(item, item.bureau?.toLowerCase() || 'combined');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Helper to find matching derogatory account: by tradeline when the parser provides one, else by creditor and number
function findDerogatoryMatch(
  item: Pick<ParsedNegativeItem, 'creditorName' | 'accountNumber' | 'amount' | 'bureau' | 'tradelineGroup'>,
  derogatoryAccounts: DerogatoryAccount[] | undefined,
): { match?: DerogatoryAccount; confidence: 'high' | 'medium' | 'low' } {
  if (!derogatoryAccounts) return { confidence: 'low' };
  if (item.tradelineGroup) {
    const linked = derogatoryAccounts.find(da => da.tradelineGroup === item.tradelineGroup);
    if (linked) return { match: linked, confidence: 'high' };
  }
  const normalizedName = item.creditorName.toLowerCase().replace(/[^a-z0-9]/g, '');
  const normalizeNumber = (value: string | undefined) => value?.replace(/\s+/g, '').toUpperCase() || undefined;
  const bureau = item.bureau?.toLowerCase();
  const specificBureau = bureau === 'transunion' || bureau === 'experian' || bureau === 'equifax' ? bureau : undefined;
  const itemNumber = normalizeNumber(item.accountNumber);

  const scored = derogatoryAccounts.map((da) => {
    const daNormalized = da.creditorName.toLowerCase().replace(/[^a-z0-9]/g, '');
    // Each bureau prints its own (masked) account number; a specific-bureau item is compared with that bureau's view only.
    const views = specificBureau ? [da[specificBureau]] : [da.transunion, da.experian, da.equifax];
    const daNumbers = views.map(view => normalizeNumber(view.accountNumber)).filter((value): value is string => !!value);
    let score = 0;

    if (itemNumber && daNumbers.includes(itemNumber)) score += 100;
    // A different account number at the same creditor is a different account (only when both sides have one).
    else if (itemNumber && daNumbers.length > 0) return { da, score: 0 };
    if (daNormalized === normalizedName) score += 45;
    else if (daNormalized.includes(normalizedName) || normalizedName.includes(daNormalized)) score += 20;

    const itemAmount = item.amount ?? 0;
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

export async function analyzeCreditReport(reportId: string, options: AnalyzeCreditReportOptions = {}): Promise<'retry' | undefined> {
  const readReport = async () => {
    const [row] = await db
      .select()
      .from(creditReports)
      .where(eq(creditReports.id, reportId))
      .limit(1);
    if (!row) throw new ReportNotFoundError();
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
    claimedAt = new Date();
    preloaded = await db.transaction(async tx => {
      const [report] = await tx.select().from(creditReports).where(eq(creditReports.id, reportId)).for('update').limit(1);
      if (!report) throw new ReportNotFoundError();
      if (!(await claimReportForProcessing(tx, reportId, claimedAt, { reserveFileHash: true }))) throw new ReportBusyError();
      // Roll back the claim itself on conflict, including review state and any billing retry.
      await assertReplaceable(tx, reportId);
      return report;
    });
  }
  const ownsLock = and(eq(creditReports.id, reportId), eq(creditReports.parseStartedAt, claimedAt));
  const lockLost = () => logServerEvent({ level: 'warn', event: 'parse_lock_lost', resourceType: 'credit_report', resourceId: reportId });

  try {
    const report = preloaded ?? await readReport();
    // R2 and parsing can stall. Only start replacing rows once the data is ready,
    // and lock the matching claim until all dependent writes have committed.
    const parsedData = await parseStoredCreditReport(report);
    assertPlainReportText(parsedData);
    const now = new Date();
    const status = await db.transaction(async (tx) => {
      const [owner] = await tx.select().from(creditReports)
        .where(ownsLock).for('update').limit(1);
      if (!owner || owner.parserReviewStatus === 'rejected') throw new ReportBusyError();
      await assertReplaceable(tx, reportId);
      return persistParsedReport(tx, { ...report, ...owner }, parsedData, options, claimedAt, now);
    });
    // Hooks and billing use other connections and must see committed results.
    // Every successful ingest repeats the notice, so one that failed the first time is retried. It only closes requests
    // still waiting that were opened before the upload: a request it already closed, or a newer one, is left alone.
    const firstImport = !report.parsedAt && !options.reviewDecision;
    if (firstImport || report.uploadedAt) {
      await onCreditReportImported(report.clientId, report.serviceEngagementId ?? null, report.uploadedAt ?? now);
    }
    if (status === 'approved') {
      const pending = await runPostImportBilling({ reportId, now: new Date(), claimedAt });
      await releaseReportClaim(reportId, claimedAt, pending);
      // Only a report parsed before can be the original report that newer billing checks were waiting on.
      if (report.parsedAt) await retryBillingWaitingOn(reportId);
      return pending && finishPendingBilling(reportId);
    }
  } catch (error) {
    if (error instanceof ReportBusyError) {
      lockLost();
      throw error;
    }
    // An unsupported file (a scanned PDF, too many pages, encrypted text in a field) is a bad upload, not a server fault.
    const unsupportedFile = error instanceof ScannedPdfError || error instanceof PdfTooLargeError || error instanceof EncryptedReportTextError;
    logServerEvent(unsupportedFile
      ? { level: 'warn', event: 'server.lib.credit.analysis.unsupported_pdf', error }
      : { level: 'error', event: 'server.lib.credit.analysis.error', error });
    const refused = error instanceof ReparseConflict && (preloaded?.parseStatus === 'completed' || options.claimed);
    const failed = await db.update(creditReports).set({
      parseStatus: refused ? 'completed' : 'failed', parseStartedAt: null,
      ...(refused && options.claimed ? { parserReviewStatus: 'needs_review' } : {}),
      parseError: error instanceof ReparseConflict ? error.message
        : unsupportedFile ? error.code
          : 'Credit report processing failed',
    }).where(ownsLock).returning({ id: creditReports.id });
    if (failed.length === 0) lockLost();
    throw error;
  }
}

type IngestionTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function persistParsedReport(
  db: IngestionTx,
  report: typeof creditReports.$inferSelect,
  parsedData: ParsedCreditData,
  options: AnalyzeCreditReportOptions,
  claimedAt: Date,
  now: Date,
): Promise<'approved' | 'needs_review'> {
    const reportId = report.id;
    const ownsLock = and(eq(creditReports.id, reportId), eq(creditReports.parseStartedAt, claimedAt));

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

    const prepared = normalization.accounts.map(({ account }) => ({ account, derived: buildCreditAccountDerivedFields(account) }));
    const parserReview = determineParserReviewStatus({
      source: parsedData.detectedSource?.source,
      signatures: parsedData.detectedSource?.signatures,
      sourceConfidence: parsedData.detectedSource?.confidence,
      accountCompleteness: prepared.map(row => row.derived.completenessScore),
      accountCount: parsedData.accounts.length,
      normalizationWarningCount: normalization.warnings.length,
    });
    // Record what the parsed content shows: a PDF's provider is known only after text extraction (ADR 0008),
    // and an AnnualCreditReport file is a free annual disclosure (45-day reinvestigation clock).
    const detected = parsedData.detectedSource;
    const detectedProvider = detected && detected.confidence !== 'low' ? detected.source : undefined;
    const reportFacts = {
      ...(!report.sourceProvider && (detectedProvider === 'identityiq' || detectedProvider === 'smartcredit') ? { sourceProvider: detectedProvider } : {}),
      ...(!report.isAnnualDisclosure && isConfidentAnnualDisclosure(detected) ? { isAnnualDisclosure: true } : {}),
    };
    if (Object.keys(reportFacts).length) {
      const updated = await db.update(creditReports).set(reportFacts).where(ownsLock).returning({ id: creditReports.id });
      if (!updated.length) throw new ReportBusyError();
      // Disputes already sent on this report get the 45-day dates in the transaction that sets the flag.
      if (reportFacts.isAnnualDisclosure) {
        const extendedDisputes = await extendDisputesForAnnualReport(db, report.clientId, reportId);
        // Audited with the writes it describes: a log line here would survive a rollback.
        if (extendedDisputes > 0) {
          await recordAdminActivity(db, {
            actorUserId: null,
            action: 'credit_report.annual_disclosure_detected',
            subjectType: 'credit_report',
            subjectId: reportId,
            metadata: { clientId: report.clientId, extendedDisputes },
          });
        }
      }
      Object.assign(report, reportFacts);
    }

    const priorHold = report.parserReviewStatus === 'needs_review' && !!(report.parsedAt || report.parseError);
    const hold = options.reviewDecision !== 'approved' && (priorHold || parserReview.status === 'needs_review');
    const holdForReview = async () => {
      const held = await db.update(creditReports).set({
        parseStatus: 'completed', parseStartedAt: null, parserReviewStatus: 'needs_review', parseError: null,
        parserConfidence: parsedData.detectedSource?.confidence === 'high' ? 90 : parsedData.detectedSource?.confidence === 'medium' ? 60 : 30,
        parsedAt: now,
        rawData: JSON.stringify({
          scores: parsedData.scores, summary: parsedData.summary, accountCount: parsedData.accounts.length,
          negativeItemCount: parsedData.negativeItems.length, ingestionPending: true,
          parserReviewReason: parserReview.reason ?? 'Staff review required',
        }),
      }).where(ownsLock).returning({ id: creditReports.id });
      if (!held.length) throw new ReportBusyError();
      return 'needs_review' as const;
    };
    // Only the first import stores a preview. On re-parse keep the previous
    // generation together until staff approves a full transactional refresh.
    if (hold && (report.parsedAt || priorHold)) return holdForReview();
    const reparse = await beginReparse(db, reportId, report.clientId);
    if (hold && reparse.hasPreviousRows) return holdForReview();
    if (!report.reportDate) {
      const derivedReportDate = deriveReportDate(parsedData, report.bureau);
      if (derivedReportDate) {
        await db.update(creditReports).set({ reportDate: derivedReportDate }).where(eq(creditReports.id, reportId));
        report.reportDate = derivedReportDate;
      }
    }
    await db.delete(consumerProfiles).where(eq(consumerProfiles.creditReportId, reportId));
    if (parsedData.consumerProfile) await saveConsumerProfile(db, report.clientId, reportId, report.bureau, parsedData.consumerProfile);

    // Store parsed accounts with completeness scoring
    const storedAccounts: Array<{ id: string; account: ParsedCreditData['accounts'][number]; bureau: string | null; number?: string }> = [];
    for (const { account, derived } of prepared) {
      const accountStatus = account.accountStatus as StandardizedAccount['accountStatus'] | undefined;
      const paymentStatus = account.paymentStatus as StandardizedAccount['paymentStatus'] | undefined;
      const accountCategory = account.accountType as StandardizedAccount['accountCategory'] | undefined;

      const { completenessScore, missingFields, remarks } = derived;

      // Re-calculate negative status and risk using metro2 functions
      // The IdentityIQ and SmartCredit parsers decide negativity per bureau; recomputing from raw statuses would mark "Unknown" negative.
      // A low-confidence detection means the generic reader handled the file, so its keyword-scan verdict is not trusted.
      const parserDecidesNegative = parsedData.detectedSource
        ? hasDedicatedParser(parsedData.detectedSource.source) && parsedData.detectedSource.confidence !== 'low'
        : /^(?:identityiq|smartcredit)-/.test(account.tradelineGroup ?? '');
      const isNegativeCalc = parserDecidesNegative
        ? account.isNegative
        : isAccountNegative({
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
        const accountId = await reparse.saveAccount({
          id: randomUUID(),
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
        storedAccounts.push({ id: accountId, account, bureau, number: accountNumber });
      }
    }

    if (hold) return holdForReview();

    // Store negative items and calculate FCRA compliance
    await db.delete(publicRecords).where(eq(publicRecords.creditReportId, reportId));
    // CRITICAL FIX: Link negative items to their corresponding credit accounts
    // ENHANCEMENT: Extract per-bureau presence data from ExtendedParsedCreditData
    const extendedData = isExtendedParsedData(parsedData) ? parsedData : undefined;
    const derogatoryAccounts = extendedData ? extendedData.derogatoryAccounts : undefined;
    // Both providers persist these: SmartCredit returns plain parsed data, so its lists come from its inquiries and profile.
    const personalInfoDisputesList = resolvePersonalInfoDisputes(parsedData);
    const inquiryDisputesList = resolveInquiryDisputes(parsedData);
    const publicRecordRows = buildPublicRecordRows(parsedData.publicRecords, { clientId: report.clientId, reportId, reportBureau: report.bureau, now });
    
    // Persist personal info disputes (names, DOB, addresses, employers). A row the report already had keeps its id.
    for (const item of personalInfoDisputesList) {
      await reparse.savePersonalInfo({
        id: randomUUID(),
        clientId: report.clientId,
        creditReportId: reportId,
        bureau: item.bureau,
        type: item.type,
        value: item.value,
        createdAt: new Date(),
      });
    }

    // Persist inquiry disputes with FCRA limit flag
    await reparse.saveInquiries(inquiryDisputesList.map((inq) => ({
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
    })));

    if (publicRecordRows.length > 0) {
      await db.insert(publicRecords).values(publicRecordRows);
    }

    const negativeItemDedup = new Set<string>();

    // Bureaus of one tradeline only share a row when they agree on type and clock (see tradelineGroupKey).
    const groupBureaus = new Map<string, Set<string>>();
    for (const { item } of normalization.negativeItems) {
      const itemBureau = item.bureau?.toLowerCase();
      if (!item.tradelineGroup || (itemBureau !== 'transunion' && itemBureau !== 'experian' && itemBureau !== 'equifax')) continue;
      const key = tradelineGroupKey(item);
      groupBureaus.set(key, (groupBureaus.get(key) ?? new Set()).add(itemBureau));
    }

    for (const { item } of normalization.negativeItems) {
      const bureau = item.bureau?.toLowerCase();
      const byCreditor = (row: (typeof storedAccounts)[number]) =>
        row.account.creditorName.trim().toLowerCase() === item.creditorName.trim().toLowerCase()
        && (!item.accountNumber || row.number === item.accountNumber)
        && (!bureau || bureau === 'combined' || row.bureau === bureau);
      // A tradeline link beats creditor and number: masked numbers can repeat across cards or differ across bureaus.
      const byTradeline = item.tradelineGroup
        ? storedAccounts.filter(row => row.account.tradelineGroup === item.tradelineGroup
          && (!bureau || bureau === 'combined' || row.bureau === bureau))
        : [];
      const candidates = byTradeline.length > 0 ? byTradeline : storedAccounts.filter(byCreditor);
      // Several views of one parser account are equivalent for a merged item.
      // Different accounts at the same creditor are never interchangeable.
      const match = new Set(candidates.map(row => row.account)).size === 1 ? candidates[0] : undefined;
      const matchedAccountId = match?.id ?? null;
      
      // Find matching derogatory account for per-bureau data
      const derogatoryMatchResult = findDerogatoryMatch(item, derogatoryAccounts);
      const derogatoryMatch = derogatoryMatchResult.match;
      const matchedAccount = match?.account;
      const presence = getNegativeItemPresence({
        item,
        reportBureau: report.bureau,
        derogatoryMatch,
        matchedAccount,
      });
      const groupKey = item.tradelineGroup ? tradelineGroupKey(item) : undefined;
      const inGroup = groupKey ? groupBureaus.get(groupKey) : undefined;
      // Keep only the bureaus whose items share this row's type and dates; outside it nothing is shown.
      const keep = (name: 'transunion' | 'experian' | 'equifax') => !inGroup || inGroup.has(name);
      const onTransunion = presence.onTransunion && keep('transunion');
      const onExperian = presence.onExperian && keep('experian');
      const onEquifax = presence.onEquifax && keep('equifax');
      const transunionDate = keep('transunion') ? presence.transunionDate : undefined;
      const experianDate = keep('experian') ? presence.experianDate : undefined;
      const equifaxDate = keep('equifax') ? presence.equifaxDate : undefined;
      const transunionStatus = keep('transunion') ? presence.transunionStatus : undefined;
      const experianStatus = keep('experian') ? presence.experianStatus : undefined;
      const equifaxStatus = keep('equifax') ? presence.equifaxStatus : undefined;

      // Deduplication: one row per tradeline group; otherwise by creditor + bureau + itemType + accountNumber
      const buildDedupKey = (bureauKey: string) => negativeItemDedupKey(item, bureauKey);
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
      
      const negativeItemId = await reparse.saveItem({
        id: randomUUID(),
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
        db,
        report.clientId,
        negativeItemId,
        item,
        report.bureau
      );
    }
    
    await reparse.finish();
    // The loaders behind cross-bureau and timeline findings read completed reports only, so the report
    // must be visible as completed before detection runs. A failure from here on still marks it failed (catch below).
    await db
      .update(creditReports)
      .set({ parseStatus: 'completed' })
      .where(eq(creditReports.id, reportId));

    // Run cross-bureau discrepancy detection for this report pull only
    await detectBureauDiscrepancies(db, report.clientId, reportId);

    // Create or update analysis
    const analysisId = randomUUID();
    const storedNegativeItems = dedupeNegativeItems(parsedData.negativeItems);
    const analysisValues = {
      id: analysisId,
      clientId: report.clientId,
      creditReportId: reportId,
      scoreTransunion: parsedData.scores.transunion ?? null,
      scoreExperian: parsedData.scores.experian ?? null,
      scoreEquifax: parsedData.scores.equifax ?? null,
      totalAccounts: parsedData.summary.totalAccounts,
      openAccounts: parsedData.summary.openAccounts,
      closedAccounts: parsedData.summary.closedAccounts,
      totalDebt: parsedData.summary.totalDebt,
      totalCreditLimit: parsedData.summary.totalCreditLimit,
      utilizationPercent: parsedData.summary.utilizationPercent,
      derogatoryCount: storedNegativeItems.filter(i => i.itemType !== 'late_payment').length,
      collectionsCount: storedNegativeItems.filter(i => i.itemType === 'collection').length,
      latePaymentCount: storedNegativeItems.filter(i => i.itemType === 'late_payment').length,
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
      recommendations: JSON.stringify(generateRecommendations(parsedData, storedNegativeItems)),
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

    // The report lock serializes imports. Preserve the observation's ID, time and notes.
    const [existingScore] = await db.select({ id: creditScoreHistory.id }).from(creditScoreHistory)
      .where(and(eq(creditScoreHistory.creditReportId, reportId), eq(creditScoreHistory.clientId, report.clientId), eq(creditScoreHistory.source, 'credit_report')))
      .orderBy(desc(creditScoreHistory.recordedAt), desc(creditScoreHistory.id)).limit(1).for('update');
    const scores = {
      scoreTransunion: analysisValues.scoreTransunion,
      scoreExperian: analysisValues.scoreExperian,
      scoreEquifax: analysisValues.scoreEquifax,
      averageScore,
    };
    if (existingScore) {
      await db.update(creditScoreHistory).set(scores).where(eq(creditScoreHistory.id, existingScore.id));
    } else {
      await db.insert(creditScoreHistory).values({
        id: randomUUID(), clientId: report.clientId, creditReportId: reportId, ...scores,
        source: 'credit_report', recordedAt: now, createdAt: now,
      });
    }

    // Update report status
    const finished = await db
      .update(creditReports)
      .set({
        parseStatus: 'completed',
        // The lock is kept (released below, after billing): deletion and a re-parse stay shut out until billing has
        // read this report, so billing never meets a deleted or half-rebuilt one.
        parserReviewStatus: 'approved',
        parseError: BILLING_PENDING,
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
    if (finished.length === 0) throw new ReportBusyError();
    return 'approved';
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

function generateRecommendations(data: ParsedCreditData, negativeItemUnits: ParsedNegativeItem[] = data.negativeItems): string[] {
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
  const collections = negativeItemUnits.filter(i => i.itemType === 'collection');
  if (collections.length > 0) {
    recommendations.push(`You have ${collections.length} collection account(s). Consider disputing inaccuracies or negotiating pay-for-delete agreements.`);
  }
  
  // Late payment recommendations
  const latePayments = negativeItemUnits.filter(i => i.itemType === 'late_payment');
  if (latePayments.length > 0) {
    recommendations.push(`You have ${latePayments.length} late payment(s) on record. Consider sending goodwill letters to creditors for removal.`);
  }
  
  // Charge-off recommendations
  const chargeOffs = negativeItemUnits.filter(i => i.itemType === 'charge_off');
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
  db: IngestionTx,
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
  db: IngestionTx,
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
    creditorName: encryptFcraCreditorName(item.creditorName),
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

async function detectBureauDiscrepancies(db: IngestionTx, clientId: string, creditReportId: string): Promise<void> {
  const comparableAccounts = await loadComparableTradelines(clientId, creditReportId, db);

  const allProfiles = await db
    .select()
    .from(consumerProfiles)
    .where(and(eq(consumerProfiles.clientId, clientId), eq(consumerProfiles.creditReportId, creditReportId)));

  // Clear existing discrepancies for this report before writing the latest pull snapshot.
  await db.delete(bureauDiscrepancies).where(eq(bureauDiscrepancies.creditReportId, creditReportId));

  const timelineFindings = await loadTimelineFindings(clientId, creditReportId, db);
  const accountDiscrepancies = [
    ...buildCrossBureauDiscrepancies(clientId, creditReportId, comparableAccounts),
    ...buildTimelineDiscrepancies(clientId, creditReportId, timelineFindings),
  ];
  if (accountDiscrepancies.length > 0) {
    await db.insert(bureauDiscrepancies).values(accountDiscrepancies.map((row) => encryptBureauDiscrepancyData(row)));
  }
  await createReinsertionWorkItems(db, clientId, timelineFindings);
  await createHeldFindingWorkItems(db, clientId, creditReportId);

  await detectPiiDiscrepancies(db, clientId, creditReportId, allProfiles);
}

/** An item whose only Findings are interpretive waits for staff review before any letter cites it. */
async function createHeldFindingWorkItems(db: IngestionTx, clientId: string, creditReportId: string): Promise<void> {
  const items = await db
    .select({ id: negativeItems.id })
    .from(negativeItems)
    .where(eq(negativeItems.creditReportId, creditReportId));
  const findings = await collectItemFindings(clientId, items.map(item => item.id), db);
  for (const item of items) {
    const mine = findings.filter(finding => finding.itemId === item.id);
    if (mine.length === 0 || mine.some(finding => finding.tier === 'objective')) continue;
    const pending = mine.filter(finding => finding.review === null);
    if (pending.length === 0) continue;
    const title = `Review held findings: item ${item.id}`;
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
      description: `Review ${pending.length} interpretive ${pending.length === 1 ? 'finding' : 'findings'} in the client's Disputes tab under Held Findings before generating a letter.`,
      priority: 'medium',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
}

/** A Reinsertion needs staff to ask the client whether the bureau's written notice arrived. */
export async function createReinsertionWorkItems(db: Pick<IngestionTx, 'select' | 'insert'>, clientId: string, findings: TimelineFinding[]): Promise<void> {
  for (const finding of findings.filter(item => item.kind === 'reinserted')) {
    // Keyed on the first account in the finding plus the bureau: later pulls append ids, so the last id moves
    // (present, absent, present, present) while the first stays. No creditor name in stored text.
    const title = `Reinsertion on ${bureauName(finding.bureau)}: account ${finding.accountIds[0]}`;
    // Tasks made before this key was stable were titled with the last id; any of the finding's ids matches one.
    const knownTitles = finding.accountIds.map(id => `Reinsertion on ${bureauName(finding.bureau)}: account ${id}`);
    const [existing] = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.clientId, clientId), inArray(tasks.title, knownTitles)))
      .limit(1);
    if (existing) continue;
    await db.insert(tasks).values({
      id: randomUUID(),
      clientId,
      title,
      description: `An account was deleted from ${bureauName(finding.bureau)} and has reappeared. Ask the client whether they received a written reinsertion notice within five business days (FCRA Section 611(a)(5)(B)). The next letter asks the bureau for the furnisher's certification and a copy of the notice.`,
      priority: 'high',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
}

/** Compares decrypted consumer profile names and addresses across bureaus; writes masked rows only. */
async function detectPiiDiscrepancies(
  db: IngestionTx,
  clientId: string,
  creditReportId: string,
  profiles: Parameters<typeof buildPiiDiscrepancies>[2],
): Promise<void> {
  const rows = buildPiiDiscrepancies(clientId, creditReportId, profiles);
  if (rows.length > 0) {
    await db.insert(bureauDiscrepancies).values(rows.map((row) => encryptBureauDiscrepancyData(row)));
  }
}
