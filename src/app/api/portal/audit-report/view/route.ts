import { NextResponse } from 'next/server';
import { db } from '@/db/client';
import { clients, auditReports } from '@/db/schema';
import { auth } from '@/lib/auth';
import { headers } from 'next/headers';
import { eq, desc } from 'drizzle-orm';
import { logServerEvent } from '@/lib/server-logger';
import { releasedAuditReportCondition } from '@/lib/audit-report-release';
import { REPORT_HTML_HEADERS } from '@/lib/safe-html';

async function getAuthenticatedUser() {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session?.user?.id) {
    return null;
  }

  return session.user;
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
    const [client] = await db
      .select()
      .from(clients)
      .where(eq(clients.userId, user.id))
      .limit(1);

    if (!client) {
      return new NextResponse('No client profile found', { status: 404 });
    }

    const [released] = await db
      .select({ reportHtml: auditReports.reportHtml })
      .from(auditReports)
      .where(releasedAuditReportCondition(client.id))
      .orderBy(desc(auditReports.releasedAt))
      .limit(1);

    if (!released) {
      return new NextResponse('Report not available', { status: 404 });
    }

    return new NextResponse(released.reportHtml, {
      headers: REPORT_HTML_HEADERS,
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.audit.report.view.error', error: error });
    return new NextResponse('Failed to generate report', { status: 500 });
  }
}
