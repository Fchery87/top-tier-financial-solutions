import { NextResponse } from 'next/server';
import { db } from '@/db/client';
import { findPortalClientId } from '@/lib/portal/client';
import { auditReports } from '@/db/schema';
import { desc } from 'drizzle-orm';
import { readableReportHtml } from '@/lib/db-encryption';
import { logServerEvent } from '@/lib/server-logger';
import { releasedAuditReportCondition } from '@/lib/audit-report-release';
import { REPORT_HTML_HEADERS } from '@/lib/safe-html';
import { getPortalSessionUser } from '@/lib/portal-session';

async function getAuthenticatedUser() {
  return getPortalSessionUser();
}

// GET - Serve the stored snapshot of the client's latest released audit report.
// Clients never get live-generated content: a newer draft or fresh analysis stays invisible
// until staff release it. The comprehensive live view is staff-only.
export async function GET() {
  const user = await getAuthenticatedUser();
  if (!user) {
    return new NextResponse('Unauthorized', { status: 401 });
  }

  try {
    const clientId = await findPortalClientId(user.id);

    if (!clientId) {
      return new NextResponse('No client profile found', { status: 404 });
    }

    const [released] = await db
      .select({ reportHtml: auditReports.reportHtml })
      .from(auditReports)
      .where(releasedAuditReportCondition(clientId))
      .orderBy(desc(auditReports.releasedAt))
      .limit(1);

    if (!released) {
      return new NextResponse('Report not available', { status: 404 });
    }

    return new NextResponse(readableReportHtml(released.reportHtml), {
      headers: REPORT_HTML_HEADERS,
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.audit.report.view.error', error: error });
    return new NextResponse('Failed to generate report', { status: 500 });
  }
}
