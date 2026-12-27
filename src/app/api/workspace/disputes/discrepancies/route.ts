import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { db } from '@/db/client';
import { bureauDiscrepancies, clients } from '@/db/schema';
import { decryptBureauDiscrepancyData, encryptUserText } from '@/lib/db-encryption';
import { hasDisallowedEncryptedInput, PLAIN_TEXT_INPUT_ERROR } from '@/lib/request-validation';
import { eq, and, isNull } from 'drizzle-orm';
import { logServerEvent } from '@/lib/server-logger';

export interface DiscrepancyWithRecommendation {
  id: string;
  creditReportId: string | null;
  discrepancyType: string;
  field: string | null;
  creditorName: string | null;
  accountNumber: string | null;
  valueTransunion: string | null;
  valueExperian: string | null;
  valueEquifax: string | null;
  severity: string;
  isDisputable: boolean;
  disputeRecommendation: string | null;
  bureausAffected: string[];
  /** Null when the finding is not a mismatch and no dispute is recommended. */
  suggestedReasonCode: string | null;
  legalBasis: string;
  unreadable: boolean;
}

// GET /api/workspace/disputes/discrepancies?clientId=xxx
export async function GET(request: NextRequest) {
  const adminUser = await requireCapability('disputes:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { searchParams } = new URL(request.url);
  const clientId = searchParams.get('clientId');
  const reportId = searchParams.get('reportId');

  if (!clientId) {
    return NextResponse.json(
      { error: 'clientId is required' },
      { status: 400 }
    );
  }

  try {
    // Fetch all unresolved discrepancies for this client
    const conditions = [
      eq(bureauDiscrepancies.clientId, clientId),
      isNull(bureauDiscrepancies.resolvedAt),
    ];

    if (reportId) {
      conditions.push(eq(bureauDiscrepancies.creditReportId, reportId));
    }

    const rawDiscrepancies = await db
      .select()
      .from(bureauDiscrepancies)
      .where(and(...conditions));

    // Enhance each discrepancy with dispute recommendations; isolate any unreadable row so one damaged record
    // does not hide the rest of the client's discrepancies.
    const enhancedDiscrepancies: DiscrepancyWithRecommendation[] = rawDiscrepancies.map((raw) => {
      let d: typeof raw;
      try {
        d = decryptBureauDiscrepancyData(raw);
      } catch (error) {
        logServerEvent({
          level: 'error',
          event: 'server.app.api.admin.disputes.discrepancies.row_unreadable',
          resourceType: 'bureau_discrepancy',
          resourceId: raw.id,
          error,
        });
        return {
          id: raw.id,
          discrepancyType: raw.discrepancyType,
          field: raw.field,
          creditorName: null,
          accountNumber: null,
          creditReportId: raw.creditReportId,
          valueTransunion: null,
          valueExperian: null,
          valueEquifax: null,
          severity: raw.severity || 'medium',
          isDisputable: false,
          disputeRecommendation: null,
          bureausAffected: [],
          suggestedReasonCode: null,
          legalBasis: 'This discrepancy cannot be shown right now.',
          unreadable: true,
        };
      }

      const bureausAffected: string[] = [];
      if (d.discrepancyType !== 'account_missing') {
        if (d.valueTransunion) bureausAffected.push('transunion');
        if (d.valueExperian) bureausAffected.push('experian');
        if (d.valueEquifax) bureausAffected.push('equifax');
      }

      // Determine suggested reason code based on discrepancy type
      let suggestedReasonCode: string | null = 'verification_required';
      let legalBasis = 'FCRA Section 611 - Right to dispute inaccurate information';

      switch (d.discrepancyType) {
        case 'account_balance':
          suggestedReasonCode = 'balance_discrepancy';
          legalBasis = 'FCRA Section 607(b) - Maximum possible accuracy required. Different bureaus report different balances, indicating at least one is inaccurate.';
          break;
        case 'account_status':
          suggestedReasonCode = 'status_inconsistency';
          legalBasis = 'FCRA Section 607(b) & Metro 2 Format Requirements - Account status codes must be accurate and consistent across all reporting.';
          break;
        case 'payment_history':
          suggestedReasonCode = 'status_inconsistency';
          legalBasis = 'FCRA Section 623(a)(2) - Furnishers must report accurate payment history. Inconsistent reporting indicates violation.';
          break;
        case 'date_mismatch':
          suggestedReasonCode = 'wrong_dates';
          legalBasis = 'Metro 2 Field Requirements - Dates must be accurate for FCRA 7-year calculation and DOFD compliance.';
          break;
        case 'account_missing':
          // An account on some bureaus and not others is not a mismatch (CONTEXT.md): there is no value that conflicts,
          // so no dispute is recommended for it.
          suggestedReasonCode = null;
          legalBasis = 'Account appears on some bureaus but not others. Not a cross-bureau mismatch; no dispute is recommended for it.';
          break;
        case 'pii_name':
        case 'pii_address':
          suggestedReasonCode = 'verification_required';
          legalBasis = 'FCRA Section 607(b) - Personal information must be accurate across all bureaus.';
          break;
      }

      return {
        id: d.id,
        discrepancyType: d.discrepancyType,
        field: d.field,
        creditorName: d.creditorName,
        accountNumber: d.accountNumber,
        creditReportId: d.creditReportId,
        valueTransunion: d.valueTransunion,
        valueExperian: d.valueExperian,
        valueEquifax: d.valueEquifax,
        severity: d.severity || 'medium',
        isDisputable: d.discrepancyType === 'account_missing' ? false : (d.isDisputable ?? true),
        disputeRecommendation: d.disputeRecommendation,
        bureausAffected,
        suggestedReasonCode,
        legalBasis,
        unreadable: false,
      };
    });

    // Group by severity for easier UI rendering
    const grouped = {
      high: enhancedDiscrepancies.filter(d => d.severity === 'high'),
      medium: enhancedDiscrepancies.filter(d => d.severity === 'medium'),
      low: enhancedDiscrepancies.filter(d => d.severity === 'low'),
    };

    return NextResponse.json({
      discrepancies: enhancedDiscrepancies,
      grouped,
      summary: {
        total: enhancedDiscrepancies.length,
        highSeverity: grouped.high.length,
        mediumSeverity: grouped.medium.length,
        lowSeverity: grouped.low.length,
        disputable: enhancedDiscrepancies.filter(d => d.isDisputable).length,
      },
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.discrepancies.error', error: error });
    return NextResponse.json(
      { error: 'Failed to fetch discrepancies' },
      { status: 500 }
    );
  }
}

// POST /api/workspace/disputes/discrepancies/resolve
export async function POST(request: NextRequest) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  try {
    const body = await request.json();
    const { discrepancyId, resolution } = body;

    if (!discrepancyId) {
      return NextResponse.json(
        { error: 'discrepancyId is required' },
        { status: 400 }
      );
    }
    if (hasDisallowedEncryptedInput(resolution)) {
      return NextResponse.json({ error: PLAIN_TEXT_INPUT_ERROR }, { status: 400 });
    }

    const clientId = typeof body.clientId === 'string' ? body.clientId : typeof body.client_id === 'string' ? body.client_id : '';
    if (!clientId) return NextResponse.json({ error: 'clientId is required' }, { status: 400 });
    const [ownedClient] = await db.select({ id: clients.id }).from(clients).where(eq(clients.id, clientId)).limit(1);
    if (!ownedClient) return NextResponse.json({ error: 'Client not found' }, { status: 404 });

    const [ownedDiscrepancy] = await db
      .select({ id: bureauDiscrepancies.id })
      .from(bureauDiscrepancies)
      .where(and(eq(bureauDiscrepancies.id, discrepancyId), eq(bureauDiscrepancies.clientId, clientId)))
      .limit(1);
    if (!ownedDiscrepancy) return NextResponse.json({ error: 'Discrepancy not found' }, { status: 404 });

    // Mark discrepancy as resolved
    await db
      .update(bureauDiscrepancies)
      .set({
        resolvedAt: new Date(),
        notes: encryptUserText(resolution || 'Resolved via dispute wizard'),
      })
      .where(and(eq(bureauDiscrepancies.id, discrepancyId), eq(bureauDiscrepancies.clientId, clientId)));

    return NextResponse.json({ success: true });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.discrepancies.error', error: error });
    return NextResponse.json(
      { error: 'Failed to resolve discrepancy' },
      { status: 500 }
    );
  }
}
