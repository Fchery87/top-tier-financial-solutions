import { NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import {
  analyzeNegativeItems,
  getBestMethodologyForBatch,
  consolidateReasonCodes,
} from '@/lib/ai-letter-generator';
import { requireLatestApprovedReportForClient } from '@/lib/parser-review-gate';
import { logServerEvent } from '@/lib/server-logger';
import { loadClientResidenceState } from '@/lib/letter-consumer-identity';
import { loadEffectiveNegativeItemsWithAccounts } from '@/lib/report-view/effective-items';

export async function POST(request: Request) {
  const user = await requireCapability('disputes:write');
  if (!user) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  try {
    const body = await request.json();
    const { clientId, itemIds, round = 1, aggressiveness = 'balanced' } = body;

    if (!clientId) {
      return NextResponse.json({ error: 'clientId is required' }, { status: 400 });
    }

    if (!itemIds || !Array.isArray(itemIds) || itemIds.length === 0) {
      return NextResponse.json(
        { error: 'itemIds array is required' },
        { status: 400 }
      );
    }
    if (typeof clientId !== 'string' || !itemIds.every((id: unknown) => typeof id === 'string' && id.length > 0)) {
      return NextResponse.json({ error: 'clientId and itemIds must be text' }, { status: 400 });
    }

    // P3.5: Validate aggressiveness parameter
    const validAggressiveness = ['conservative', 'balanced', 'aggressive'].includes(aggressiveness)
      ? aggressiveness
      : 'balanced';

    const reportGate = await requireLatestApprovedReportForClient(clientId);
    if (!reportGate.allowed) {
      return NextResponse.json(
        { error: reportGate.reason || 'The latest credit report must be approved before analysis.' },
        { status: 409 }
      );
    }

    // Fetch the negative items from database with related credit account data for Metro 2 analysis
    // Effective values (staff corrections applied), item and linked account. The ids come from the request,
    // so every one must exist and belong to this client: otherwise 404, never a cross-client read.
    const requestedIds = [...new Set<string>(itemIds)];
    const loaded = await loadEffectiveNegativeItemsWithAccounts({ ids: requestedIds }, { includeNotDisputing: true });
    const ownedIds = new Set(loaded.filter((item) => item.clientId === clientId).map((item) => item.id));
    if (requestedIds.some((id) => !ownedIds.has(id))) {
      return NextResponse.json({ error: 'No items found with provided IDs' }, { status: 404 });
    }
    const items = loaded.map((item) => ({
      ...item,
      accountStatus: item.account?.accountStatus ?? null,
      accountType: item.account?.accountType ?? null,
      balance: item.account?.balance ?? null,
      creditLimit: item.account?.creditLimit ?? null,
      highCredit: item.account?.highCredit ?? null,
      pastDueAmount: item.account?.pastDueAmount ?? null,
      paymentStatus: item.account?.paymentStatus ?? null,
      dateOpened: item.account?.dateOpened ?? null,
      remarks: item.account?.remarks ?? null,
      monthlyPayment: item.account?.monthlyPayment ?? null,
      dateOfLastPayment: item.account?.dateOfLastPayment ?? null,
    }));

    if (items.length === 0) {
      return NextResponse.json(
        { error: 'No items found with provided IDs' },
        { status: 404 }
      );
    }

    const clientState = await loadClientResidenceState(clientId);

    // Transform items for analysis with all available Metro 2 data
    const itemsForAnalysis = items.map(item => ({
      clientState,
      counselReviewed: false,
      id: item.id,
      creditorName: item.creditorName,
      originalCreditor: item.originalCreditor,
      itemType: item.itemType,
      amount: item.amount,
      dateReported: item.dateReported?.toISOString() || null,
      dateOfFirstDelinquency: item.dateOfFirstDelinquency?.toISOString() || null,
      bureauStatedRemovalDate: item.bureauStatedRemovalDate?.toISOString() || null,
      dateOfLastActivity: item.dateOfLastActivity?.toISOString() || null,
      bureau: item.bureau,
      riskSeverity: item.riskSeverity,
      // Metro 2 relevant fields from credit account
      accountStatus: item.accountStatus,
      accountType: item.accountType,
      currentBalance: item.balance,
      creditLimit: item.creditLimit,
      highCredit: item.highCredit,
      pastDueAmount: item.pastDueAmount,
      paymentStatus: item.paymentStatus,
      paymentHistoryGrid: item.account?.paymentHistoryGrid
        ? (() => {
            try {
              const parsed = JSON.parse(item.account.paymentHistoryGrid) as Record<string, unknown>;
              const grid = parsed[item.bureau || ''];
              return grid && typeof grid === 'object' && !Array.isArray(grid) ? grid as Record<string, string> : null;
            } catch { return null; }
          })()
        : null,
      dateOpened: item.dateOpened?.toISOString() || null,
      remarks: item.remarks,
      monthlyPayment: item.monthlyPayment,
      dateOfLastPayment: item.dateOfLastPayment?.toISOString() || null,
    }));

    // P3.5: Run AI analysis on all items with aggressiveness parameter
    const analyses = analyzeNegativeItems(itemsForAnalysis, round, validAggressiveness as 'conservative' | 'balanced' | 'aggressive');

    // Get best methodology for the batch
    const recommendedMethodology = getBestMethodologyForBatch(analyses);

    // Consolidate all reason codes
    const allReasonCodes = consolidateReasonCodes(analyses);

    // Consolidate all Metro 2 violations and FCRA issues
    const allMetro2Violations = [...new Set(analyses.flatMap(a => a.metro2Violations))];
    const allFcraIssues = [...new Set(analyses.flatMap(a => a.fcraIssues))];

    // Calculate overall confidence
    const avgConfidence = analyses.reduce((sum, a) => sum + a.confidence, 0) / analyses.length;

    return NextResponse.json({
      analyses,
      summary: {
        itemCount: analyses.length,
        recommendedMethodology,
        allReasonCodes,
        allMetro2Violations,
        allFcraIssues,
        averageConfidence: Math.round(avgConfidence * 100) / 100,
        analysisNotes: analyses.map(a => `${a.creditorName}: ${a.analysisNotes}`).join('\n'),
      },
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.analyze.items.error', error: error });
    return NextResponse.json(
      { error: 'Failed to analyze items' },
      { status: 500 }
    );
  }
}
