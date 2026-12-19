import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { analysisRecency } from '@/lib/credit-analysis-recency';
import { clients, creditAnalyses, serviceEngagements, user } from '@/db/schema';
import { decryptClientName } from '@/lib/client-display-identity';
import { checkStageGate } from '@/lib/client-workspace/stage-gate';
import { selectPrimaryEngagement } from '@/lib/client-workspace/stage-steps';
import {
  GROUP_ENTRY_STAGE,
  STAGE_GROUPS,
  setEngagementStage,
  stageGroupFor,
  type StageGroup,
} from '@/lib/client-workspace/stages';

export interface PipelineClient {
  id: string;
  engagementId: string | null;
  firstName: string;
  lastName: string;
  email: string;
  stage: StageGroup;
  lifecycleStage: string | null;
  assignedTo: string | null;
  assignedToName: string | null;
  latestScore: number | null;
  daysInStage: number;
  createdAt: string;
  updatedAt: string;
}

export interface PipelineData {
  stages: Record<StageGroup, PipelineClient[]>;
  counts: Record<StageGroup, number> & { total: number };
}

const DAY_MS = 86_400_000;

/**
 * Every non-archived client, placed by the stage group of its primary active engagement
 * (service_engagements.lifecycle_stage is canonical). A client with no active engagement sits in Lead.
 */
export async function loadPipeline(now: Date): Promise<PipelineData> {
  const rows = await db
    .select({
      id: clients.id,
      firstName: clients.firstName,
      lastName: clients.lastName,
      email: clients.email,
      assignedTo: clients.assignedTo,
      assignedToName: user.name,
      createdAt: clients.createdAt,
      updatedAt: clients.updatedAt,
    })
    .from(clients)
    .leftJoin(user, eq(clients.assignedTo, user.id))
    .where(isNull(clients.archivedAt))
    .orderBy(desc(clients.updatedAt));

  const clientIds = rows.map((row) => row.id);
  const engagements = clientIds.length
    ? await db
        .select({
          id: serviceEngagements.id,
          clientId: serviceEngagements.clientId,
          serviceType: serviceEngagements.serviceType,
          lifecycleStage: serviceEngagements.lifecycleStage,
          openedAt: serviceEngagements.openedAt,
          updatedAt: serviceEngagements.updatedAt,
        })
        .from(serviceEngagements)
        .where(and(inArray(serviceEngagements.clientId, clientIds), eq(serviceEngagements.status, 'active')))
    : [];

  const latestScores = clientIds.length
    ? await db
        .select({
          clientId: creditAnalyses.clientId,
          avgScore: sql<number>`COALESCE(
            (${creditAnalyses.scoreTransunion} + ${creditAnalyses.scoreExperian} + ${creditAnalyses.scoreEquifax}) /
            NULLIF(
              CASE WHEN ${creditAnalyses.scoreTransunion} IS NOT NULL THEN 1 ELSE 0 END +
              CASE WHEN ${creditAnalyses.scoreExperian} IS NOT NULL THEN 1 ELSE 0 END +
              CASE WHEN ${creditAnalyses.scoreEquifax} IS NOT NULL THEN 1 ELSE 0 END,
              0
            ),
            NULL
          )`.as('avg_score'),
        })
        .from(creditAnalyses)
        .where(inArray(creditAnalyses.clientId, clientIds))
        .orderBy(desc(analysisRecency))
    : [];
  const scoreMap = new Map<string, number>();
  for (const score of latestScores) {
    if (!scoreMap.has(score.clientId) && score.avgScore) scoreMap.set(score.clientId, Math.round(score.avgScore));
  }

  const stages = Object.fromEntries(STAGE_GROUPS.map((group) => [group, [] as PipelineClient[]])) as PipelineData['stages'];
  const counts = { ...Object.fromEntries(STAGE_GROUPS.map((group) => [group, 0])), total: 0 } as PipelineData['counts'];

  for (const row of rows) {
    const engagement = selectPrimaryEngagement(engagements.filter((entry) => entry.clientId === row.id));
    const group = engagement ? stageGroupFor(engagement.lifecycleStage) : 'lead';
    const since = engagement?.updatedAt ?? row.updatedAt ?? row.createdAt ?? now;
    const name = decryptClientName(row.firstName, row.lastName);
    stages[group].push({
      id: row.id,
      engagementId: engagement?.id ?? null,
      firstName: name.firstName,
      lastName: name.lastName,
      email: row.email,
      stage: group,
      lifecycleStage: engagement?.lifecycleStage ?? null,
      assignedTo: row.assignedTo,
      assignedToName: row.assignedToName,
      latestScore: scoreMap.get(row.id) ?? null,
      daysInStage: Math.max(0, Math.floor((now.getTime() - since.getTime()) / DAY_MS)),
      createdAt: row.createdAt?.toISOString() ?? '',
      updatedAt: row.updatedAt?.toISOString() ?? '',
    });
    counts[group] += 1;
    counts.total += 1;
  }
  return { stages, counts };
}

export type MoveToGroupResult =
  | { result: 'moved' | 'unchanged' }
  | { result: 'not_found' }
  | { result: 'no_active_engagement' }
  | { result: 'client_archived' }
  | { result: 'stage_changed' }
  | { result: 'gate_blocked'; blockingChecks: string[] }
  | { result: 'new_engagement' };

/** Moves the client's primary active engagement into a stage group, running the Compliance Gate like every stage writer. */
export async function moveClientToStageGroup(input: { clientId: string; group: StageGroup; now: Date }): Promise<MoveToGroupResult> {
  const [client] = await db.select({ id: clients.id, archivedAt: clients.archivedAt }).from(clients).where(eq(clients.id, input.clientId)).limit(1);
  if (!client) return { result: 'not_found' };
  if (client.archivedAt) return { result: 'client_archived' };
  const engagements = await db
    .select({
      id: serviceEngagements.id,
      serviceType: serviceEngagements.serviceType,
      lifecycleStage: serviceEngagements.lifecycleStage,
      openedAt: serviceEngagements.openedAt,
    })
    .from(serviceEngagements)
    .where(and(eq(serviceEngagements.clientId, input.clientId), eq(serviceEngagements.status, 'active')));
  const engagement = selectPrimaryEngagement(engagements);
  if (!engagement) return { result: 'no_active_engagement' };
  if (stageGroupFor(engagement.lifecycleStage) === input.group) return { result: 'unchanged' };

  const target = GROUP_ENTRY_STAGE[input.group];
  const gate = await checkStageGate({ engagementId: engagement.id, from: engagement.lifecycleStage, to: target });
  if (!gate.allowed) {
    return gate.reason === 'gate_blocked' ? { result: 'gate_blocked', blockingChecks: gate.blockingChecks } : { result: 'new_engagement' };
  }
  const outcome = await setEngagementStage({ engagementId: engagement.id, stage: target, now: input.now, expectedFrom: engagement.lifecycleStage });
  return outcome.result === 'updated' ? { result: 'moved' } : { result: outcome.result };
}
