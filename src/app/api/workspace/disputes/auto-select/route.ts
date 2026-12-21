import { NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { db } from '@/db/client';
import {
  analyzeNegativeItems,
  consolidateReasonCodes,
  getBestMethodologyForBatch,
} from '@/lib/ai-letter-generator';
import { requireLatestApprovedReportForClient } from '@/lib/parser-review-gate';
import { buildCreditorStrategyInsights, getRecommendedMethodologyForCreditor } from '@/lib/creditor-strategy-insights';
import { disputeOutcomes } from '@/db/schema';
import { logServerEvent } from '@/lib/server-logger';
import { loadClientResidenceState } from '@/lib/letter-consumer-identity';
import { isGenuinelyDisputable } from '@/lib/disputes/auto-select-policy';
import { loadEffectiveNegativeItemsWithAccounts } from '@/lib/report-view/effective-items';

export async function POST(request: Request) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  try {
    const body = await request.json();
    const { clientId, round = 1 } = body || {};

    if (!clientId) {
      return NextResponse.json({ error: 'clientId is required' }, { status: 400 });
    }

    const reportGate = await requireLatestApprovedReportForClient(clientId);
    if (!reportGate.allowed) {
      return NextResponse.json(
        { error: reportGate.reason || 'The latest credit report must be approved before auto-select.' },
        { status: 409 }
      );
    }

    // Pull all negative items for the client with related account data to improve analysis quality
    // Effective values; not-disputing items are left out of auto-select.
    const items = (await loadEffectiveNegativeItemsWithAccounts({ clientId })).map((item) => ({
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
      return NextResponse.json({
        recommended_item_ids: [],
        analyses: [],
        summary: { total_items: 0, recommended_count: 0 },
      });
    }

    const clientState = await loadClientResidenceState(clientId);
    const analyses = analyzeNegativeItems(
      items.map((item) => ({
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
      })),
      round,
    );

    // Only objective reasons select an item: the bare verification_required every item type carries is not one.
    const statusById = new Map(items.map((item) => [item.id, { accountStatus: item.accountStatus, paymentStatus: item.paymentStatus }]));
    const recommendedAnalyses = analyses.filter((analysis) => isGenuinelyDisputable(analysis, statusById.get(analysis.itemId) ?? {}));

    const recommendedItemIds = recommendedAnalyses.map((a) => a.itemId);
    const recommendedReasonCodes = consolidateReasonCodes(recommendedAnalyses);

    let recommendedMethodology = getBestMethodologyForBatch(
      recommendedAnalyses.length > 0 ? recommendedAnalyses : analyses,
    );

    try {
      const outcomeRows = await db
        .select({
          creditorName: disputeOutcomes.creditorName,
          methodology: disputeOutcomes.methodology,
          itemType: disputeOutcomes.itemType,
          outcome: disputeOutcomes.outcome,
        })
        .from(disputeOutcomes);
      const insights = buildCreditorStrategyInsights(outcomeRows);
      const prioritizedCreditor = items.find(item => recommendedItemIds.includes(item.id))?.creditorName ?? items[0]?.creditorName;
      const historicalMethodology = prioritizedCreditor
        ? getRecommendedMethodologyForCreditor(prioritizedCreditor, insights)
        : null;
      if (historicalMethodology && round === 1) {
        recommendedMethodology = historicalMethodology;
      }
    } catch (historyError) {
      logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.auto.select.error', error: historyError });
    }
    const averageConfidence = analyses.reduce((sum, a) => sum + a.confidence, 0) / analyses.length;

    return NextResponse.json({
      recommended_item_ids: recommendedItemIds,
      analyses,
      summary: {
        itemCount: analyses.length,
        recommendedCount: recommendedItemIds.length,
        recommendedMethodology,
        recommendedReasonCodes,
        allReasonCodes: recommendedReasonCodes,
        allMetro2Violations: recommendedAnalyses.flatMap((analysis) => analysis.metro2Violations),
        allFcraIssues: recommendedAnalyses.flatMap((analysis) => analysis.fcraIssues),
        averageConfidence: Math.round(averageConfidence * 100) / 100,
      },
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.auto.select.error', error: error });
    return NextResponse.json({ error: 'Failed to auto-select disputable items' }, { status: 500 });
  }
}
