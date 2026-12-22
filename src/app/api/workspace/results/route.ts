import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db/client';
import { disputes, clients, negativeItems, creditScoreHistory } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { eq, and, gte, desc } from 'drizzle-orm';
import { PERSONAL_INFORMATION_NAME } from '@/lib/disputes/typed-subject';
import { getSecondaryBureau } from '@/lib/secondary-bureaus';
import { logServerEvent } from '@/lib/server-logger';
import { decryptClientName } from '@/lib/client-display-identity';
import { decryptDisputeData, decryptNegativeItemData, DECRYPTION_FAILED } from '@/lib/db-encryption';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { withLiveCorrections } from '@/lib/report-view/effective-items';
import { ALL_BUREAU_IDS } from '@/lib/typed-dispute-items';

/** The reporting category of a deleted dispute: its item kind, or the tradeline's item type. */
function resultItemType(row: { dispute: { itemKind: string | null }; negativeItem: { itemType: string } | null }): string {
  const kind = row.dispute.itemKind;
  return kind && kind !== 'tradeline' ? kind : row.negativeItem?.itemType || 'unknown';
}

/** A dispute without a stored name still says what it was about. */
function fallbackName(dispute: { itemKind: string | null; itemId: string | null }): string {
  if (dispute.itemKind === 'personal_info') return PERSONAL_INFORMATION_NAME;
  return (dispute.itemKind === 'secondary_bureau' && dispute.itemId ? getSecondaryBureau(dispute.itemId)?.name : null) || 'Unknown';
}

/** creditorName is an encrypted column on both rows: decrypt before it leaves the server. */
function decryptedCreditorName(
  negativeItem: { creditorName: string | null } | null,
  dispute: { creditorName: string | null; itemKind: string | null; itemId: string | null },
): string {
  const fromItem = negativeItem ? decryptNegativeItemData({ creditorName: negativeItem.creditorName }).creditorName : null;
  const fromDispute = decryptDisputeData({ creditorName: dispute.creditorName }).creditorName;
  return (typeof fromItem === 'string' && fromItem !== DECRYPTION_FAILED && fromItem)
    || (typeof fromDispute === 'string' && fromDispute !== DECRYPTION_FAILED && fromDispute)
    || fallbackName(dispute);
}

function toISOStringSafe(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export async function GET(request: NextRequest) {
  const adminUser = await requireCapability('disputes:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { searchParams } = new URL(request.url);
  const range = searchParams.get('range') || 'month';

  try {
    // Calculate date range
    const now = new Date();
    let startDate: Date;
    
    switch (range) {
      case 'week':
        startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        break;
      case 'month':
        startDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
        break;
      default:
        startDate = new Date(0); // All time
    }

    // Get all deleted disputes with client info
    const deletedDisputes = await db
      .select({
        dispute: disputes,
        client: clients,
        negativeItem: negativeItems,
      })
      .from(disputes)
      .leftJoin(clients, eq(disputes.clientId, clients.id))
      .leftJoin(negativeItems, eq(disputes.negativeItemId, negativeItems.id))
      .where(eq(disputes.outcome, 'deleted'))
      .orderBy(desc(disputes.responseReceivedAt));

    // Filter by date range
    const filteredDisputes = range === 'all' 
      ? deletedDisputes
      : deletedDisputes.filter(d => {
          const deletedAt = d.dispute.responseReceivedAt;
           return deletedAt && deletedAt >= startDate;
         });

    const effectiveItems = await withLiveCorrections(
      'negative_item',
      filteredDisputes.map(({ negativeItem }) => negativeItem).filter((item): item is NonNullable<typeof item> => Boolean(item)),
    );
    const effectiveById = new Map(effectiveItems.map((item) => [item.id, item]));
    const auditedClients = new Set<string>();
    for (const row of filteredDisputes) {
      if (auditedClients.has(row.dispute.clientId)) continue;
      await recordSensitiveRead(db, {
        kind: 'client_record',
        actorUserId: adminUser.id,
        clientId: row.dispute.clientId,
        route: '/api/workspace/results',
        requestId: request.headers.get('x-request-id') || crypto.randomUUID(),
      });
      auditedClients.add(row.dispute.clientId);
    }

    // Calculate total deletions
    const totalDeletions = filteredDisputes.length;

    // Deletions this month and week
    const oneMonthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    
    const deletionsThisMonth = deletedDisputes.filter(d => {
      const deletedAt = d.dispute.responseReceivedAt;
      return deletedAt && deletedAt >= oneMonthAgo;
    }).length;

    const deletionsThisWeek = deletedDisputes.filter(d => {
      const deletedAt = d.dispute.responseReceivedAt;
      return deletedAt && deletedAt >= oneWeekAgo;
    }).length;

    // Calculate total amount removed
    const totalAmountRemoved = filteredDisputes.reduce((sum, d) => {
      return sum + (d.negativeItem?.amount || 0);
    }, 0);

    // Group by bureau
    const byBureau: Record<string, number> = Object.fromEntries(
      ALL_BUREAU_IDS.map((bureau) => [bureau, filteredDisputes.filter(d => d.dispute.bureau === bureau).length]),
    );

    // Group by item type
    const byItemType: Record<string, number> = {};
    for (const d of filteredDisputes) {
      const itemType = resultItemType(d);
      byItemType[itemType] = (byItemType[itemType] || 0) + 1;
    }

    // Get all disputes for success rate calculation
    const allDisputes = await db
      .select()
      .from(disputes)
      .where(
        and(
          gte(disputes.createdAt, range === 'all' ? new Date(0) : startDate)
        )
      );

    // One cohort: the disputes created in the range. Resolved ones have an outcome other than still pending, and the
    // numerator is the deletions among those same resolved disputes, so the rate cannot exceed 100% by construction.
    const resolvedDisputes = allDisputes.filter(d => d.outcome !== null && d.outcome !== 'pending');
    const deletedInCohort = resolvedDisputes.filter(d => d.outcome === 'deleted').length;
    const successRate = resolvedDisputes.length > 0
      ? Math.round((deletedInCohort / resolvedDisputes.length) * 100)
      : 0;

    // Get score history to calculate average improvement
    const clientsWithDeletions = [
      ...new Set(
        filteredDisputes
          .map((d) => d.dispute.clientId)
          .filter((clientId): clientId is string => typeof clientId === 'string' && clientId.length > 0),
      ),
    ];
    
    let totalScoreIncrease = 0;
    let clientsWithScoreData = 0;

    for (const clientId of clientsWithDeletions) {
      const scores = await db
        .select()
        .from(creditScoreHistory)
        .where(eq(creditScoreHistory.clientId, clientId))
        .orderBy(creditScoreHistory.recordedAt);

      if (scores.length >= 2) {
        const firstScore = scores[0].averageScore;
        const lastScore = scores[scores.length - 1].averageScore;
        
        if (firstScore && lastScore) {
          totalScoreIncrease += lastScore - firstScore;
          clientsWithScoreData++;
        }
      }
    }

    const averageScoreIncrease = clientsWithScoreData > 0
      ? Math.round(totalScoreIncrease / clientsWithScoreData)
      : 0;

    // Recent wins (top 10)
    const recentWins = filteredDisputes.slice(0, 10).map(d => ({
      id: d.dispute.id,
      client_id: d.dispute.clientId,
      client_name: d.client ? decryptClientName(d.client.firstName, d.client.lastName).fullName : 'Unknown',
       creditor_name: decryptedCreditorName(effectiveById.get(d.negativeItem?.id || '') || d.negativeItem, d.dispute),
      item_type: resultItemType(d),
      bureau: d.dispute.bureau,
      amount: d.negativeItem?.amount || null,
      deleted_at: toISOStringSafe(d.dispute.responseReceivedAt) || toISOStringSafe(d.dispute.updatedAt) || '',
      dispute_id: d.dispute.id,
      dispute_round: d.dispute.round,
      item_kind: d.dispute.itemKind,
      item_id: d.dispute.itemId,
    }));

    // Top performers (clients with most deletions)
    const clientDeletionCounts: Record<string, { 
      client_id: string;
      client_name: string;
      deletions_count: number;
      score_increase: number;
    }> = {};

    for (const d of filteredDisputes) {
      const clientId = d.dispute.clientId;
      if (!clientDeletionCounts[clientId]) {
        clientDeletionCounts[clientId] = {
          client_id: clientId,
          client_name: d.client ? decryptClientName(d.client.firstName, d.client.lastName).fullName : 'Unknown',
          deletions_count: 0,
          score_increase: 0,
        };
      }
      clientDeletionCounts[clientId].deletions_count++;
    }

    // Add score increases to top performers
    for (const clientId of Object.keys(clientDeletionCounts)) {
      const scores = await db
        .select()
        .from(creditScoreHistory)
        .where(eq(creditScoreHistory.clientId, clientId))
        .orderBy(creditScoreHistory.recordedAt);

      if (scores.length >= 2) {
        const firstScore = scores[0].averageScore;
        const lastScore = scores[scores.length - 1].averageScore;
        
        if (firstScore && lastScore) {
          clientDeletionCounts[clientId].score_increase = lastScore - firstScore;
        }
      }
    }

    const topPerformers = Object.values(clientDeletionCounts)
      .sort((a, b) => b.deletions_count - a.deletions_count)
      .slice(0, 10);

    return NextResponse.json({
      total_deletions: totalDeletions,
      deletions_this_month: deletionsThisMonth,
      deletions_this_week: deletionsThisWeek,
      total_amount_removed: totalAmountRemoved,
      average_score_increase: averageScoreIncrease,
      success_rate: successRate,
      by_bureau: byBureau,
      by_item_type: byItemType,
      recent_wins: recentWins,
      top_performers: topPerformers,
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.results.error', error: error });
    return NextResponse.json(
      { error: 'Failed to fetch results' },
      { status: 500 }
    );
  }
}
