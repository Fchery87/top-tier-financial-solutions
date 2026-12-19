import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { findPortalClientId } from '@/lib/portal/client';
import { clients, auditReports } from '@/db/schema';
import { eq, desc } from 'drizzle-orm';
import { releasedAuditReportCondition } from '@/lib/audit-report-release';

import type { BureauSummary, BureauCreditUtilization } from '@/lib/parsers/pdf-parser';
import { logServerEvent } from '@/lib/server-logger';
import { decryptClientName } from '@/lib/client-display-identity';
import { getPortalSessionUser } from '@/lib/portal-session';

async function getAuthenticatedUser() {
  return getPortalSessionUser();
}

// GET - Check if client has an audit report available
export async function GET(_request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    // Find the client record linked to this user
    const clientId = await findPortalClientId(user.id);

    if (!clientId) {
      return NextResponse.json({ 
        has_report: false,
        message: 'No client profile found. Please contact support.' 
      });
    }

    const [client] = await db
      .select({ firstName: clients.firstName, lastName: clients.lastName })
      .from(clients)
      .where(eq(clients.id, clientId))
      .limit(1);
    if (!client) {
      return NextResponse.json({ has_report: false, message: 'No client profile found. Please contact support.' });
    }

    // Clients only ever see the stored data of their latest released report, never live analyses.
    const [savedReport] = await db
      .select()
      .from(auditReports)
      .where(releasedAuditReportCondition(clientId))
      .orderBy(desc(auditReports.releasedAt))
      .limit(1);

    if (!savedReport) {
      return NextResponse.json({ has_report: false });
    }

    return NextResponse.json({
      has_report: true,
      client_name: decryptClientName(client.firstName, client.lastName).fullName,
      report_date: (savedReport.releasedAt ?? savedReport.generatedAt)?.toISOString(),
      scores: {
        transunion: savedReport.scoreTransunion,
        experian: savedReport.scoreExperian,
        equifax: savedReport.scoreEquifax,
      },
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.portal.audit.report.error', error: error });
    return NextResponse.json({ error: 'Failed to check report status' }, { status: 500 });
  }
}

// Helper functions for empty bureau data
function _createEmptyBureauSummary(): BureauSummary {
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

function _createEmptyCreditUtilization(): BureauCreditUtilization {
  const emptyUtil = { balance: 0, limit: 0, percent: 0, rating: 'no_data' as const };
  return {
    transunion: { ...emptyUtil },
    experian: { ...emptyUtil },
    equifax: { ...emptyUtil },
    total: { ...emptyUtil },
  };
}
