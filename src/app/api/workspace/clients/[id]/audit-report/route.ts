import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { analysisRecency } from '@/lib/credit-analysis-recency';
import { clients, creditAnalyses, auditReports, creditReports, serviceEngagements } from '@/db/schema';
import { effectiveAuditCounts, loadAuditItems } from '@/lib/report-view/effective-items';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { and, eq, desc } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { generateAuditReportHTML, calculateProjectedScoreIncrease, type AuditReportData } from '@/lib/audit-report';
import { generateCreditAnalysisReportHTML, type CreditAnalysisReportData } from '@/lib/credit-analysis-report';
import { parseHtmlCreditReport } from '@/lib/parsers/html-parser';
import { getFileFromR2 } from '@/lib/r2-storage';
import type { BureauSummary, BureauCreditUtilization, ExtendedParsedCreditData } from '@/lib/parsers/pdf-parser';
import { logServerEvent } from '@/lib/server-logger';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { decryptClientName } from '@/lib/client-display-identity';
import { DECRYPTION_FAILED, decryptClientData, encryptReportHtml } from '@/lib/db-encryption';
import { REPORT_HTML_HEADERS } from '@/lib/safe-html';

/** Reports render the readable phone number, never the stored ciphertext or the decryption-failure sentinel. */
function decryptClientPhone(phone: string | null): string | null {
  if (!phone) return null;
  const decrypted = decryptClientData({ phone }).phone;
  return typeof decrypted === 'string' && decrypted !== DECRYPTION_FAILED ? decrypted : null;
}

// GET - Generate and return report HTML (preview)
// Query params: ?type=comprehensive (default) | simple
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('clients:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id: clientId } = await params;
  const searchParams = request.nextUrl.searchParams;
  const reportType = searchParams.get('type') || 'comprehensive';

  try {
    // Get client info
    const [client] = await db
      .select()
      .from(clients)
      .where(eq(clients.id, clientId))
      .limit(1);

    if (!client) {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }

    await recordSensitiveRead(db, {
      kind: 'client_record',
      actorUserId: adminUser.id,
      clientId: client.id,
      route: request.nextUrl.pathname,
      requestId: request.headers.get('x-request-id') ?? 'unavailable',
    });

    // For comprehensive report, try to get fresh parsed data from latest credit report
    if (reportType === 'comprehensive') {
      const [latestReport] = await db
        .select()
        .from(creditReports)
        .where(eq(creditReports.clientId, clientId))
        .orderBy(desc(creditReports.uploadedAt))
        .limit(1);

      if (latestReport && latestReport.fileType === 'html') {
        try {
          // Get file from R2 and parse it fresh
          const fileBuffer = await getFileFromR2(latestReport.fileUrl);
          const htmlContent = fileBuffer.toString('utf-8');
          // Route by detected provider, as import does; only IdentityIQ fills the extended sections.
          const parsedData: ExtendedParsedCreditData = parseHtmlCreditReport(htmlContent);

          // The comprehensive report needs the IdentityIQ parser's extended sections. Any other parse (the generic
          // reader, SmartCredit, a low-confidence guess) has none and would read as "no derogatory items", so it
          // takes the simple report below.
          const source = parsedData.detectedSource;
          if (source?.source === 'identityiq' && source.confidence !== 'low' && parsedData.derogatoryAccounts && parsedData.bureauSummary) {
            // Build comprehensive report data
            const comprehensiveData: CreditAnalysisReportData = {
              client: {
                firstName: decryptClientName(client.firstName, client.lastName).firstName,
                lastName: decryptClientName(client.firstName, client.lastName).lastName,
                email: client.email,
                phone: decryptClientPhone(client.phone),
              },
              reportDate: latestReport.reportDate?.toISOString() || new Date().toISOString(),
              bureauSummary: parsedData.bureauSummary || createEmptyBureauSummary(),
              bureauPersonalInfo: parsedData.bureauPersonalInfo,
              personalInfoDisputes: parsedData.personalInfoDisputes,
              inquiryDisputes: parsedData.inquiryDisputes,
              creditUtilization: parsedData.creditUtilization || createEmptyCreditUtilization(),
              derogatoryAccounts: parsedData.derogatoryAccounts || [],
              publicRecords: parsedData.publicRecords || [],
              inquiries: parsedData.inquiries.map(inq => ({
                creditorName: inq.creditorName,
                inquiryDate: inq.inquiryDate,
                bureau: inq.bureau,
                inquiryType: inq.inquiryType,
              })),
              companyInfo: {
                name: 'Top Tier Financial Solutions',
                address: '2141 Cortelyou Road',
                city: 'Brooklyn',
                state: 'NY',
                zip: '11226',
                email: 'info@toptierfinancialsolutions.com',
                phone: '(347) 699-4664',
                officePhone: '(800) 478-7119',
                fax: '(718) 489-4145',
                website: 'https://www.toptierfinancialsolutions.com',
                preparedBy: 'Frantz Chery',
              },
            };

            const reportHtml = generateCreditAnalysisReportHTML(comprehensiveData);

            return new NextResponse(reportHtml, {
              headers: REPORT_HTML_HEADERS,
            });
          }
        } catch (parseError) {
          logServerEvent({
            level: 'warn',
            event: 'credit-report.preview-parse.failed',
            requestId: request.headers.get('x-request-id') ?? 'unavailable',
            route: request.nextUrl.pathname,
            method: request.method,
            actorUserId: adminUser.id,
            resourceType: 'client_record',
            resourceId: client.id,
            error: parseError,
          });
          // Fall through to simple report
        }
      }
    }

    // Fallback to simple report or if type=simple
    const [analysis] = await db
      .select()
      .from(creditAnalyses)
      .where(eq(creditAnalyses.clientId, clientId))
      .orderBy(desc(analysisRecency))
      .limit(1);

    const { negItems, accounts } = await loadAuditItems(clientId);

    const reportData: AuditReportData = {
      client: {
        name: decryptClientName(client.firstName, client.lastName).fullName,
        email: client.email,
        phone: decryptClientPhone(client.phone),
      },
      scores: {
        transunion: analysis?.scoreTransunion || null,
        experian: analysis?.scoreExperian || null,
        equifax: analysis?.scoreEquifax || null,
      },
      negativeItems: negItems.map(item => ({
        itemType: item.itemType,
        creditorName: item.creditorName,
        amount: item.amount,
        riskSeverity: item.riskSeverity || 'medium',
        recommendedAction: item.recommendedAction,
        bureau: item.bureau,
      })),
      accounts: accounts.map(acc => ({
        creditorName: acc.creditorName,
        accountType: acc.accountType,
        balance: acc.balance,
        creditLimit: acc.creditLimit,
        isNegative: acc.isNegative || false,
      })),
      summary: {
        totalAccounts: analysis?.totalAccounts || accounts.length,
        openAccounts: analysis?.openAccounts || 0,
        totalDebt: analysis?.totalDebt || 0,
        totalCreditLimit: analysis?.totalCreditLimit || 0,
        utilizationPercent: analysis?.utilizationPercent || null,
        ...effectiveAuditCounts(negItems),
      },
      recommendations: analysis?.recommendations ? JSON.parse(analysis.recommendations) : [],
      generatedAt: new Date(),
    };

    const reportHtml = generateAuditReportHTML(reportData);

    return new NextResponse(reportHtml, {
      headers: REPORT_HTML_HEADERS,
    });
  } catch (error) {
    logServerEvent({
      level: 'error',
      event: 'credit-report.preview.failed',
      requestId: request.headers.get('x-request-id') ?? 'unavailable',
      route: request.nextUrl.pathname,
      method: request.method,
      status: 500,
      actorUserId: adminUser.id,
      resourceType: 'client_record',
      resourceId: clientId,
      error,
    });
    return NextResponse.json({ error: 'Failed to generate report' }, { status: 500 });
  }
}

// Helper functions to create empty bureau data
function createEmptyBureauSummary(): BureauSummary {
  const emptyMetrics = {
    creditScore: undefined,
    lenderRank: undefined,
    scoreScale: undefined,
    reportDate: undefined,
    totalAccounts: 0,
    openAccounts: 0,
    closedAccounts: 0,
    delinquent: 0,
    derogatory: 0,
    collection: 0,
    balances: 0,
    payments: 0,
    publicRecords: 0,
    inquiries: 0,
  };
  return {
    transunion: { ...emptyMetrics },
    experian: { ...emptyMetrics },
    equifax: { ...emptyMetrics },
  };
}

function createEmptyCreditUtilization(): BureauCreditUtilization {
  const emptyUtil = { balance: 0, limit: 0, percent: 0, rating: 'no_data' as const };
  return {
    transunion: { ...emptyUtil },
    experian: { ...emptyUtil },
    equifax: { ...emptyUtil },
    total: { ...emptyUtil },
  };
}

// POST - Generate and save a draft report. Clients see nothing until staff release it.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('clients:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id: clientId } = await params;

  // The body is optional. The release status is never read from it: reports always save as drafts.
  const body = await request.json().catch(() => null) as { service_engagement_id?: unknown; serviceEngagementId?: unknown } | null;
  const rawEngagementId = body?.service_engagement_id ?? body?.serviceEngagementId;
  if (rawEngagementId !== undefined && rawEngagementId !== null && (typeof rawEngagementId !== 'string' || !rawEngagementId.trim())) {
    return NextResponse.json({ code: 'INVALID_ENGAGEMENT', error: 'service_engagement_id must be a non-empty string' }, { status: 400 });
  }
  const serviceEngagementId = typeof rawEngagementId === 'string' ? rawEngagementId.trim() : null;

  try {
    // Get client info
    const [client] = await db
      .select()
      .from(clients)
      .where(eq(clients.id, clientId))
      .limit(1);

    if (!client) {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }

    if (serviceEngagementId) {
      const [engagement] = await db
        .select({ id: serviceEngagements.id, serviceType: serviceEngagements.serviceType })
        .from(serviceEngagements)
        .where(and(eq(serviceEngagements.id, serviceEngagementId), eq(serviceEngagements.clientId, clientId)))
        .limit(1);
      if (!engagement) {
        return NextResponse.json({ code: 'ENGAGEMENT_NOT_FOUND', error: 'Service engagement not found for this client' }, { status: 404 });
      }
      if (engagement.serviceType !== 'credit_audit') {
        return NextResponse.json({ code: 'ENGAGEMENT_NOT_CREDIT_AUDIT', error: 'Audit reports can only be attached to a credit audit engagement' }, { status: 400 });
      }
    }

    // Get latest analysis
    const [analysis] = await db
      .select()
      .from(creditAnalyses)
      .where(eq(creditAnalyses.clientId, clientId))
      .orderBy(desc(analysisRecency))
      .limit(1);

    const { negItems, accounts } = await loadAuditItems(clientId);

    // Build report data
    const reportData: AuditReportData = {
      client: {
        name: decryptClientName(client.firstName, client.lastName).fullName,
        email: client.email,
        phone: decryptClientPhone(client.phone),
      },
      scores: {
        transunion: analysis?.scoreTransunion || null,
        experian: analysis?.scoreExperian || null,
        equifax: analysis?.scoreEquifax || null,
      },
      negativeItems: negItems.map(item => ({
        itemType: item.itemType,
        creditorName: item.creditorName,
        amount: item.amount,
        riskSeverity: item.riskSeverity || 'medium',
        recommendedAction: item.recommendedAction,
        bureau: item.bureau,
      })),
      accounts: accounts.map(acc => ({
        creditorName: acc.creditorName,
        accountType: acc.accountType,
        balance: acc.balance,
        creditLimit: acc.creditLimit,
        isNegative: acc.isNegative || false,
      })),
      summary: {
        totalAccounts: analysis?.totalAccounts || accounts.length,
        openAccounts: analysis?.openAccounts || 0,
        totalDebt: analysis?.totalDebt || 0,
        totalCreditLimit: analysis?.totalCreditLimit || 0,
        utilizationPercent: analysis?.utilizationPercent || null,
        ...effectiveAuditCounts(negItems),
      },
      recommendations: analysis?.recommendations ? JSON.parse(analysis.recommendations) : [],
      generatedAt: new Date(),
    };

    const reportHtml = generateAuditReportHTML(reportData);
    const projectedIncrease = calculateProjectedScoreIncrease(reportData.negativeItems);

    // Save to database
    const reportId = randomUUID();
    const now = new Date();

    await db.insert(auditReports).values({
      id: reportId,
      clientId,
      generatedById: adminUser.id,
      reportHtml: encryptReportHtml(reportHtml),
      scoreTransunion: analysis?.scoreTransunion || null,
      scoreExperian: analysis?.scoreExperian || null,
      scoreEquifax: analysis?.scoreEquifax || null,
      negativeItemsCount: negItems.length,
      totalDebt: analysis?.totalDebt || null,
      projectedScoreIncrease: projectedIncrease,
      sentViaEmail: false,
      serviceEngagementId,
      releaseStatus: 'draft',
      generatedAt: now,
      createdAt: now,
    });

    return NextResponse.json({
      id: reportId,
      client_id: clientId,
      generated_at: now.toISOString(),
      release_status: 'draft',
      service_engagement_id: serviceEngagementId,
      negative_items_count: negItems.length,
      projected_score_increase: projectedIncrease,
      scores: {
        transunion: analysis?.scoreTransunion || null,
        experian: analysis?.scoreExperian || null,
        equifax: analysis?.scoreEquifax || null,
      },
    }, { status: 201 });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.clients.id.audit.report.error', error: error });
    return NextResponse.json({ error: 'Failed to save report' }, { status: 500 });
  }
}
