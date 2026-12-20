import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { db } from '@/db/client';
import { disputeOutcomes } from '@/db/schema';
import { triageItems } from '@/lib/dispute-triage';
import { buildCreditorStrategyInsights } from '@/lib/creditor-strategy-insights';
import { logServerEvent } from '@/lib/server-logger';
import { loadItemCrossBureauFindings } from '@/lib/cross-bureau-loader';
import { loadTimelineFindings } from '@/lib/item-timeline-loader';
import { loadEffectiveNegativeItemsWithAccounts } from '@/lib/report-view/effective-items';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';

export async function POST(request: NextRequest) {
  const admin = await requireCapability('disputes:write');
  if (!admin) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  try {
    const body = await request.json();
    const { clientId, round = 1, itemIds }: { clientId?: string; round?: number; itemIds?: string[] } = body;

    if (!clientId) {
      return NextResponse.json({ error: 'clientId is required' }, { status: 400 });
    }

    // Effective values; not-disputing items are left out of triage suggestions.
    const loaded = itemIds && itemIds.length > 0
      ? (await loadEffectiveNegativeItemsWithAccounts({ ids: itemIds })).filter((item) => item.clientId === clientId)
      : await loadEffectiveNegativeItemsWithAccounts({ clientId });
    await recordSensitiveRead(db, {
      kind: 'client_record',
      actorUserId: admin.id,
      clientId,
      route: request.nextUrl.pathname,
      requestId: request.headers.get('x-request-id') || crypto.randomUUID(),
    });
    const items = loaded.map((item) => ({
      ...item,
      accountNumber: item.account?.accountNumber ?? null,
      accountType: item.account?.accountType ?? null,
      paymentHistoryGrid: item.account?.paymentHistoryGrid ?? null,
    }));

    const triageReady = items.map((item) => {
      let paymentHistoryGrid: Record<string, Record<string, string>> | null = null;
      try {
        if (item.paymentHistoryGrid) {
          paymentHistoryGrid = JSON.parse(item.paymentHistoryGrid) as Record<string, Record<string, string>>;
        }
      } catch {
        paymentHistoryGrid = null;
      }

      return {
        id: item.id,
        creditorName: item.creditorName,
        originalCreditor: item.originalCreditor,
        accountNumber: item.accountNumber,
        itemType: item.itemType,
        accountType: item.accountType,
        paymentHistoryGrid,
        amount: item.amount,
        dateReported: item.dateReported?.toISOString() ?? null,
        dateOfFirstDelinquency: item.dateOfFirstDelinquency?.toISOString() ?? null,
        bureauStatedRemovalDate: item.bureauStatedRemovalDate?.toISOString() ?? null,
        dateOfLastActivity: item.dateOfLastActivity?.toISOString() ?? null,
        riskSeverity: item.riskSeverity ?? 'medium',
        recommendedAction: item.recommendedAction,
        onTransunion: item.onTransunion ?? undefined,
        onExperian: item.onExperian ?? undefined,
        onEquifax: item.onEquifax ?? undefined,
        bureau: item.bureau ?? null,
        transunionStatus: item.transunionStatus,
        experianStatus: item.experianStatus,
        equifaxStatus: item.equifaxStatus,
      };
    });

    // Historical per-creditor strategy learning across all recorded outcomes.
    // Advisory only — the deterministic policy engine still gates what is allowed.
    let insights = buildCreditorStrategyInsights([]);
    try {
      const outcomeRows = await db
        .select({
          creditorName: disputeOutcomes.creditorName,
          methodology: disputeOutcomes.methodology,
          itemType: disputeOutcomes.itemType,
          outcome: disputeOutcomes.outcome,
        })
        .from(disputeOutcomes);
      insights = buildCreditorStrategyInsights(outcomeRows);
    } catch (insightError) {
      logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.triage.error', error: insightError });
    }

    const crossBureauFindings = await loadItemCrossBureauFindings(clientId, items);
    const crossBureauItemIds = [...crossBureauFindings.entries()]
      .filter(([, findings]) => findings.some(finding => finding.tier === 'objective'))
      .map(([itemId]) => itemId);

    const reagedItemIds: string[] = [];
    const reinsertedItemIds: string[] = [];
    for (const reportId of new Set(items.map(item => item.creditReportId))) {
      const timeline = await loadTimelineFindings(clientId, reportId);
      for (const item of items.filter(candidate => candidate.creditReportId === reportId && candidate.creditAccountId)) {
        const mine = timeline.filter(finding => finding.accountIds.includes(item.creditAccountId as string));
        if (mine.some(finding => finding.kind === 'reaged')) reagedItemIds.push(item.id);
        if (mine.some(finding => finding.kind === 'reinserted')) reinsertedItemIds.push(item.id);
      }
    }

    const summary = triageItems(triageReady, round, insights, { crossBureauItemIds, reagedItemIds, reinsertedItemIds });

    return NextResponse.json({
      success: true,
      round,
      items: triageReady.length,
      historicalRecommendations: summary.historicalRecommendations || {},
      ...summary,
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.triage.error', error: error });
    return NextResponse.json({ error: 'Failed to triage items' }, { status: 500 });
  }
}
