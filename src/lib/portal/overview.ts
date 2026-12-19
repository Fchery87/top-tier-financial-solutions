import { and, desc, eq, lte, or, asc, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  clientAgreements,
  creditReports,
  auditReports,
  disputeCycles,
  disputes,
  messageThreads,
  negativeItems,
  serviceEngagements,
  tasks,
} from '@/db/schema';
import { buildComplianceGateStatus } from '@/lib/compliance-gate';
import { syncComplianceGate } from '@/lib/compliance-gate-sync';
import { buildDocumentChecklist } from '@/lib/document-checklist';
import { listChecklistDocuments, listClientDocuments } from '@/lib/client-documents/store';
import { buildClientProgressSnapshot } from '@/lib/client-progress-snapshot';
import { releasedAuditReportCondition, releasedScoreCutoff } from '@/lib/audit-report-release';
import { DECRYPTION_FAILED, decryptNegativeItemData } from '@/lib/db-encryption';
import { cancellationWindow, type CancellationWindowState } from '@/lib/client-agreements/cancellation-window';
import { effectiveCancellationDeadline, formatCancellationDeadline } from '@/lib/client-agreements/business-days';
import { findOpenCancellation, type OpenCancellation } from '@/lib/client-agreements/open-cancellation';
import { findPortalClientId } from './client';
import type {
  DisputeStats, Document, PortalDispute, PortalTask, ScoreHistoryEntry, ScoreSummary,
} from '@/components/portal/types';

/*
 * Client-facing reads for the portal, shared by the `/api/portal/*` routes and the server-rendered portal pages.
 * Every function takes a client id that the caller resolved from the portal session
 * (`eq(clients.userId, session.user.id)`), and every query is scoped to that client id. Outputs are snake_case,
 * the shape the routes already returned. None of them reads contact data or storage keys.
 */

export type PortalOnboarding = {
  engagement_id: string | null;
  lifecycle_stage?: string;
  is_ready_for_first_work: boolean;
  blockers: Array<{ key: string; label: string }>;
  document_checklist?: Array<{ key: string; label: string; completed: boolean }>;
};

/** Onboarding blockers from the active engagement's Compliance Gate, with labels only (no internal notes). */
export async function loadPortalOnboarding(clientId: string): Promise<PortalOnboarding> {
  const [engagement] = await db
    .select({ id: serviceEngagements.id, lifecycleStage: serviceEngagements.lifecycleStage })
    .from(serviceEngagements)
    .where(and(eq(serviceEngagements.clientId, clientId), eq(serviceEngagements.status, 'active')))
    .limit(1);
  if (!engagement) return { engagement_id: null, blockers: [], is_ready_for_first_work: false };

  const records = await syncComplianceGate(engagement.id);
  const gate = buildComplianceGateStatus(records ?? []);
  const documents = await listChecklistDocuments(clientId);
  return {
    engagement_id: engagement.id,
    lifecycle_stage: engagement.lifecycleStage,
    is_ready_for_first_work: gate.is_ready_for_first_work,
    blockers: gate.checks.filter((check) => !check.passed).map((check) => ({ key: check.key, label: check.label })),
    document_checklist: buildDocumentChecklist(documents),
  };
}

export type PortalProgressSnapshot = ReturnType<typeof buildClientProgressSnapshot>;

export async function loadPortalProgressSnapshot(clientId: string): Promise<PortalProgressSnapshot> {
  const [engagement] = await db
    .select({ id: serviceEngagements.id, lifecycleStage: serviceEngagements.lifecycleStage })
    .from(serviceEngagements)
    .where(and(eq(serviceEngagements.clientId, clientId), eq(serviceEngagements.status, 'active')))
    .limit(1);
  const visibleTasks = await db
    .select({ status: tasks.status, visibleToClient: tasks.visibleToClient, isBlocking: tasks.isBlocking })
    .from(tasks)
    .where(eq(tasks.clientId, clientId));
  const documents = await listChecklistDocuments(clientId);
  const cycles = await db.select({ status: disputeCycles.status }).from(disputeCycles).where(eq(disputeCycles.clientId, clientId));
  const reviewedDisputes = await db.select({ outcome: disputes.outcome }).from(disputes).where(eq(disputes.clientId, clientId));
  const reportPulls = await db
    .select({ id: creditReports.id })
    .from(creditReports)
    .where(engagement ? eq(creditReports.serviceEngagementId, engagement.id) : eq(creditReports.clientId, clientId));

  return buildClientProgressSnapshot({
    engagement,
    tasks: visibleTasks,
    documentChecklist: buildDocumentChecklist(documents),
    cycles,
    disputes: reviewedDisputes,
    reportPulls,
  });
}

/** Disputes as the client may see them: no internal reasons, notes or letter content. */
export async function loadPortalDisputes(clientId: string): Promise<{ disputes: PortalDispute[]; stats: DisputeStats }> {
  const rows = await db
    .select({ dispute: disputes, negativeItem: negativeItems })
    .from(disputes)
    .leftJoin(negativeItems, and(eq(disputes.negativeItemId, negativeItems.id), eq(negativeItems.clientId, clientId)))
    .where(eq(disputes.clientId, clientId))
    .orderBy(desc(disputes.createdAt));

  return {
    disputes: rows.map(({ dispute, negativeItem }) => ({
      id: dispute.id,
      bureau: dispute.bureau,
      status: dispute.status ?? 'draft',
      round: dispute.round ?? 1,
      creditor_name: readableCreditor(dispute.creditorName || negativeItem?.creditorName),
      item_type: negativeItem?.itemType || null,
      sent_at: dispute.sentAt?.toISOString() || null,
      response_deadline: dispute.responseDeadline?.toISOString() || null,
      outcome: dispute.outcome,
      outcome_date: dispute.responseReceivedAt?.toISOString() || null,
      created_at: dispute.createdAt?.toISOString() || null,
    })),
    stats: {
      total: rows.length,
      in_progress: rows.filter((row) => ['sent', 'in_progress'].includes(row.dispute.status || '')).length,
      deleted: rows.filter((row) => row.dispute.outcome === 'deleted').length,
      awaiting: rows.filter((row) => row.dispute.status === 'sent' && !row.dispute.outcome).length,
    },
  };
}

function readableCreditor(creditorName: string | null | undefined) {
  const name = decryptNegativeItemData({ creditorName }).creditorName;
  return typeof name === 'string' && name && name !== DECRYPTION_FAILED ? name : 'Item under dispute';
}

/** Use the released snapshot, never a mutable observation or a manual staff entry. */
export async function loadPortalScoreHistory(clientId: string): Promise<{ history: ScoreHistoryEntry[]; summary: ScoreSummary | null }> {
  const cutoff = await releasedScoreCutoff(clientId);
  if (!cutoff) return { history: [], summary: null };

  const releases = await db
    .select({ id: auditReports.id, recordedAt: auditReports.releasedAt, scoreTransunion: auditReports.scoreTransunion,
      scoreExperian: auditReports.scoreExperian, scoreEquifax: auditReports.scoreEquifax })
    .from(auditReports)
    .where(and(releasedAuditReportCondition(clientId), lte(auditReports.releasedAt, cutoff)))
    .orderBy(desc(auditReports.releasedAt), desc(auditReports.id))
    .limit(12);
  const history = releases.flatMap(entry => {
    const scores = [entry.scoreTransunion, entry.scoreExperian, entry.scoreEquifax].filter((n): n is number => n !== null && n > 0);
    return scores.length ? [{ ...entry, averageScore: Math.round(scores.reduce((sum, n) => sum + n, 0) / scores.length) }] : [];
  });

  const latest = history[0];
  const oldest = history[history.length - 1];
  return {
    history: history.map((entry) => ({
      id: entry.id,
      score_transunion: entry.scoreTransunion,
      score_experian: entry.scoreExperian,
      score_equifax: entry.scoreEquifax,
      average_score: entry.averageScore,
      recorded_at: entry.recordedAt?.toISOString() ?? '',
    })),
    summary: latest
      ? {
          current_average: latest.averageScore,
          starting_average: oldest.averageScore,
          total_change: (latest.averageScore || 0) - (oldest.averageScore || 0),
          current_scores: { transunion: latest.scoreTransunion, experian: latest.scoreExperian, equifax: latest.scoreEquifax },
          records_count: history.length,
        }
      : null,
  };
}

/** Open tasks staff marked visible to the client. */
export async function loadPortalTasks(clientId: string): Promise<PortalTask[]> {
  const rows = await db
    .select()
    .from(tasks)
    .where(and(
      eq(tasks.clientId, clientId),
      eq(tasks.visibleToClient, true),
      or(eq(tasks.status, 'todo'), eq(tasks.status, 'in_progress'), eq(tasks.status, 'review')),
    ))
    .orderBy(asc(tasks.dueDate), asc(tasks.createdAt));
  return rows.map((task) => ({
    id: task.id,
    title: task.title,
    description: task.description,
    status: (task.status ?? 'todo') as PortalTask['status'],
    priority: (task.priority ?? 'medium') as PortalTask['priority'],
    due_date: task.dueDate?.toISOString() || null,
    is_blocking: Boolean(task.isBlocking),
    created_at: task.createdAt?.toISOString() || null,
  }));
}

/** The client's documents with review status and rejection reason; the storage key is never included. */
export async function loadPortalDocuments(clientId: string): Promise<Document[]> {
  const documents = await listClientDocuments(clientId);
  return documents.map((document) => ({
    id: document.id,
    file_name: document.fileName,
    file_type: document.documentType,
    document_type: document.documentType,
    mime_type: document.mimeType,
    file_size: document.fileSize,
    uploaded_by: document.uploadedByKind,
    review_status: document.reviewStatus,
    rejection_reason: document.rejectionReason,
    created_at: document.createdAt?.toISOString() ?? '',
    reviewed_at: document.reviewedAt?.toISOString() ?? null,
  }));
}

export type PortalEngagement = {
  id: string;
  service_type: 'credit_audit' | 'credit_restoration';
  status: 'active' | 'closed' | 'superseded';
  lifecycle_stage: string;
  opened_at: string;
  closed_at: string | null;
  closure_reason: string | null;
};

/** The engagement the portal is about: the newest active one, else the newest of any status (e.g. just cancelled). */
export async function loadPortalEngagement(clientId: string): Promise<PortalEngagement | null> {
  const [engagement] = await db
    .select({
      id: serviceEngagements.id,
      serviceType: serviceEngagements.serviceType,
      status: serviceEngagements.status,
      lifecycleStage: serviceEngagements.lifecycleStage,
      openedAt: serviceEngagements.openedAt,
      closedAt: serviceEngagements.closedAt,
      closureReason: serviceEngagements.closureReason,
    })
    .from(serviceEngagements)
    .where(eq(serviceEngagements.clientId, clientId))
    .orderBy(sql`case when ${serviceEngagements.status} = 'active' then 0 else 1 end`, desc(serviceEngagements.openedAt))
    .limit(1);
  if (!engagement) return null;
  return {
    id: engagement.id,
    service_type: engagement.serviceType,
    status: engagement.status,
    lifecycle_stage: engagement.lifecycleStage,
    opened_at: engagement.openedAt.toISOString(),
    closed_at: engagement.closedAt?.toISOString() ?? null,
    closure_reason: engagement.closureReason,
  };
}

export type PortalAgreementSummary = {
  id: string;
  status: string;
  signed_at: string | null;
  cancellation_deadline: string | null;
  /** The effective deadline with time and zone, ready to show (e.g. "... at 11:59 PM SST"). */
  cancellation_deadline_label: string | null;
  cancellation_window: CancellationWindowState;
  cancelled_at: string | null;
  /** A signed agreement still inside its window, even when a newer agreement is pending. */
  open_cancellation: OpenCancellation | null;
};

/** The client's newest agreement that is not a draft, with its Cancellation Window. */
export async function loadPortalAgreementSummary(clientId: string, now: Date): Promise<PortalAgreementSummary | null> {
  const [agreement] = await db
    .select({
      id: clientAgreements.id,
      status: clientAgreements.status,
      signedAt: clientAgreements.signedAt,
      cancellationDeadline: clientAgreements.cancellationDeadline,
      cancelledAt: clientAgreements.cancelledAt,
    })
    .from(clientAgreements)
    .where(and(
      eq(clientAgreements.clientId, clientId),
      or(eq(clientAgreements.status, 'pending'), eq(clientAgreements.status, 'signed'), eq(clientAgreements.status, 'cancelled')),
    ))
    .orderBy(desc(clientAgreements.createdAt))
    .limit(1);
  if (!agreement) return null;
  const deadline = agreement.status === 'signed' ? effectiveCancellationDeadline(agreement) : agreement.cancellationDeadline;
  return {
    id: agreement.id,
    status: agreement.status ?? 'pending',
    signed_at: agreement.signedAt?.toISOString() ?? null,
    cancellation_deadline: deadline?.toISOString() ?? null,
    cancellation_deadline_label: deadline ? formatCancellationDeadline(deadline) : null,
    cancellation_window: cancellationWindow(agreement, now),
    cancelled_at: agreement.cancelledAt?.toISOString() ?? null,
    open_cancellation: await findOpenCancellation(clientId, now),
  };
}

/** Threads with a staff reply the client has not read. */
export async function countUnreadPortalThreads(clientId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(messageThreads)
    .where(and(eq(messageThreads.clientId, clientId), sql`${messageThreads.unreadByClient} > 0`));
  return Number(row?.count ?? 0);
}

export type PortalOverview =
  | { has_client: false }
  | {
      has_client: true;
      engagement: PortalEngagement | null;
      agreement: PortalAgreementSummary | null;
      onboarding: PortalOnboarding;
      progress: PortalProgressSnapshot;
      tasks: PortalTask[];
      disputes: PortalDispute[];
      dispute_stats: DisputeStats;
      score_history: ScoreHistoryEntry[];
      score_summary: ScoreSummary | null;
      documents: Document[];
      unread_threads: number;
    };

/**
 * Everything the portal Overview renders, loaded on the server in one pass (replacing the browser's fetch
 * waterfall). It depends only on `service_engagements` and the client's own records, never on `client_cases`.
 */
export async function loadPortalOverview(userId: string, now: Date): Promise<PortalOverview> {
  const clientId = await findPortalClientId(userId);
  if (!clientId) return { has_client: false };

  const [engagement, agreement, onboarding, progress, taskList, disputeView, scores, documents, unreadThreads] = await Promise.all([
    loadPortalEngagement(clientId),
    loadPortalAgreementSummary(clientId, now),
    loadPortalOnboarding(clientId),
    loadPortalProgressSnapshot(clientId),
    loadPortalTasks(clientId),
    loadPortalDisputes(clientId),
    loadPortalScoreHistory(clientId),
    loadPortalDocuments(clientId),
    countUnreadPortalThreads(clientId),
  ]);

  return {
    has_client: true,
    engagement,
    agreement,
    onboarding,
    progress,
    tasks: taskList,
    disputes: disputeView.disputes,
    dispute_stats: disputeView.stats,
    score_history: scores.history,
    score_summary: scores.summary,
    documents,
    unread_threads: unreadThreads,
  };
}
