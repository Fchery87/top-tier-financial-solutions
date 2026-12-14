import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { clients, creditReports, negativeItems, creditAccounts, creditScoreHistory } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { and, eq, desc } from 'drizzle-orm';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { compareReportData, reviewReportPulls } from '@/lib/report-comparison';
import { logServerEvent } from '@/lib/server-logger';
import { decryptClientName } from '@/lib/client-display-identity';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('clients:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id: clientId } = await params;
  const { searchParams } = new URL(request.url);
  const reportId1 = searchParams.get('report1');
  const reportId2 = searchParams.get('report2');

  try {
    // Verify client exists
    const [client] = await db
      .select()
      .from(clients)
      .where(eq(clients.id, clientId))
      .limit(1);

    if (!client) {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }

    // Get all reports for this client
    const reports = await db
      .select()
      .from(creditReports)
      .where(eq(creditReports.clientId, clientId))
      .orderBy(desc(creditReports.uploadedAt));

    if (reports.length < 2) {
      return NextResponse.json({
        error: 'Need at least 2 credit reports to compare',
        reports_count: reports.length,
      }, { status: 400 });
    }

    // Use provided report IDs or default to most recent vs second most recent
    const olderReportId = reportId1 || reports[1]?.id;
    const newerReportId = reportId2 || reports[0]?.id;

    if (!olderReportId || !newerReportId) {
      return NextResponse.json({ error: 'Could not determine reports to compare' }, { status: 400 });
    }

    // Both reports must belong to this client: a report id from the query string is never trusted.
    const [olderReport] = await db
      .select()
      .from(creditReports)
      .where(and(eq(creditReports.id, olderReportId), eq(creditReports.clientId, clientId)))
      .limit(1);

    const [newerReport] = await db
      .select()
      .from(creditReports)
      .where(and(eq(creditReports.id, newerReportId), eq(creditReports.clientId, clientId)))
      .limit(1);

    if (!olderReport || !newerReport) {
      return NextResponse.json({ error: 'Credit report not found' }, { status: 404 });
    }

    // Get negative items from both reports
    const olderNegativeItems = await db
      .select()
      .from(negativeItems)
      .where(eq(negativeItems.creditReportId, olderReportId));

    const newerNegativeItems = await db
      .select()
      .from(negativeItems)
      .where(eq(negativeItems.creditReportId, newerReportId));

    // Get accounts from both reports
    const olderAccounts = await db
      .select()
      .from(creditAccounts)
      .where(eq(creditAccounts.creditReportId, olderReportId));

    const newerAccounts = await db
      .select()
      .from(creditAccounts)
      .where(eq(creditAccounts.creditReportId, newerReportId));

    // Get score history for comparison period
    const scoreHistory = await db
      .select()
      .from(creditScoreHistory)
      .where(eq(creditScoreHistory.clientId, clientId))
      .orderBy(desc(creditScoreHistory.recordedAt));

    const reviewGate = reviewReportPulls(
      { report: olderReport, negativeItems: olderNegativeItems },
      { report: newerReport, negativeItems: newerNegativeItems },
    );

    if (!reviewGate.approved) {
      return NextResponse.json(
        {
          error: 'Both report pulls must be parser-approved before comparison.',
          code: reviewGate.code,
        },
        { status: 409 }
      );
    }

    // Compare and find differences
    const comparison = compareReportData(
      {
        report: olderReport,
        negativeItems: olderNegativeItems,
        accounts: olderAccounts,
      },
      {
        report: newerReport,
        negativeItems: newerNegativeItems,
        accounts: newerAccounts,
      }
    );

    // Audit both report reads before any report data leaves the server; a failed write fails the read.
    for (const creditReportId of [olderReport.id, newerReport.id]) {
      await recordSensitiveRead(db, {
        kind: 'credit_report',
        actorUserId: adminUser.id,
        creditReportId,
        route: request.nextUrl.pathname,
        requestId: request.headers.get('x-request-id') ?? 'unavailable',
      });
    }

    // Get score at each report time
    const olderScoreRecord = scoreHistory.find(s => 
      s.creditReportId === olderReportId
    );
    const newerScoreRecord = scoreHistory.find(s => 
      s.creditReportId === newerReportId
    );

    return NextResponse.json({
      client: {
        id: client.id,
        name: decryptClientName(client.firstName, client.lastName).fullName,
      },
      older_report: {
        id: olderReport.id,
        uploaded_at: olderReport.uploadedAt?.toISOString(),
        bureau: olderReport.bureau,
        report_date: olderReport.reportDate?.toISOString(),
        scores: olderScoreRecord ? {
          transunion: olderScoreRecord.scoreTransunion,
          experian: olderScoreRecord.scoreExperian,
          equifax: olderScoreRecord.scoreEquifax,
          average: olderScoreRecord.averageScore,
        } : null,
      },
      newer_report: {
        id: newerReport.id,
        uploaded_at: newerReport.uploadedAt?.toISOString(),
        bureau: newerReport.bureau,
        report_date: newerReport.reportDate?.toISOString(),
        scores: newerScoreRecord ? {
          transunion: newerScoreRecord.scoreTransunion,
          experian: newerScoreRecord.scoreExperian,
          equifax: newerScoreRecord.scoreEquifax,
          average: newerScoreRecord.averageScore,
        } : null,
      },
      comparison: {
        ...comparison,
        score_changes: calculateScoreChanges(olderScoreRecord, newerScoreRecord),
      },
      available_reports: reports.map(r => ({
        id: r.id,
        uploaded_at: r.uploadedAt?.toISOString(),
        bureau: r.bureau,
        report_date: r.reportDate?.toISOString(),
      })),
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.clients.id.compare.reports.error', error: error });
    return NextResponse.json(
      { error: 'Failed to compare reports' },
      { status: 500 }
    );
  }
}

function calculateScoreChanges(
  older: typeof creditScoreHistory.$inferSelect | undefined,
  newer: typeof creditScoreHistory.$inferSelect | undefined
) {
  if (!older || !newer) {
    return null;
  }

  const changes: Array<{
    bureau: string;
    older_score: number | null;
    newer_score: number | null;
    change: number;
  }> = [];

  const bureaus = [
    { key: 'transunion', older: older.scoreTransunion, newer: newer.scoreTransunion },
    { key: 'experian', older: older.scoreExperian, newer: newer.scoreExperian },
    { key: 'equifax', older: older.scoreEquifax, newer: newer.scoreEquifax },
  ];

  for (const { key, older: olderScore, newer: newerScore } of bureaus) {
    if (olderScore !== null || newerScore !== null) {
      changes.push({
        bureau: key,
        older_score: olderScore,
        newer_score: newerScore,
        change: (newerScore || 0) - (olderScore || 0),
      });
    }
  }

  const olderAvg = older.averageScore;
  const newerAvg = newer.averageScore;

  return {
    by_bureau: changes,
    average_change: olderAvg && newerAvg ? newerAvg - olderAvg : null,
    total_improvement: changes.reduce((sum, c) => sum + Math.max(0, c.change), 0),
  };
}
