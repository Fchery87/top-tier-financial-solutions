import { roundLetters } from '@/lib/dispute-policy-decision';
import { randomUUID } from 'crypto';
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, lt, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  clientAgreements,
  clientIdentityDocuments,
  clientNotificationPreferences,
  clientRequests,
  clients,
  creditReports,
  disputes,
  serviceEngagements,
  tasks,
  type ClientRequest,
  type ClientRequestKind,
  type IdentityDocType,
} from '@/db/schema';
import { recordAdminActivity } from '@/lib/admin-activity';
import { countUnresolvedRejections } from '@/lib/client-requests/rules';
import { NOT_SENT_STATUSES } from '@/lib/client-requests/sent-disputes';

/** Statuses of a request the client still owes. Escalated requests are still waiting. */
export const WAITING_STATUSES = ['open', 'escalated'] as const;

export type FulfilledByKind = 'client' | 'staff' | 'system';

const waiting = () => inArray(clientRequests.status, [...WAITING_STATUSES]);

/**
 * Matches the partial unique index key exactly: a null document type compares as 'other' and a null dispute
 * round as 0, the same coalesces `client_requests_one_open` indexes on.
 */
function sameKey(input: { clientId: string; kind: ClientRequestKind; documentType: IdentityDocType | null; disputeRound: number | null }): SQL {
  return and(
    eq(clientRequests.clientId, input.clientId),
    eq(clientRequests.kind, input.kind),
    sql`coalesce(${clientRequests.documentType}::text, 'other') = ${input.documentType ?? 'other'}`,
    sql`coalesce(${clientRequests.disputeRound}, 0) = ${input.disputeRound ?? 0}`,
  )!;
}

/**
 * Opens a request unless the same one is already waiting. The database enforces "one waiting request per key"
 * through the `client_requests_one_open` partial unique index, so concurrent callers cannot create duplicates.
 */
export async function openRequest(input: {
  clientId: string;
  engagementId: string | null;
  kind: ClientRequestKind;
  documentType?: IdentityDocType | null;
  disputeRound?: number | null;
  requestedById: string | null;
  now: Date;
}): Promise<{ result: 'opened'; id: string } | { result: 'exists'; id: string }> {
  const key = {
    clientId: input.clientId,
    kind: input.kind,
    documentType: input.documentType ?? null,
    disputeRound: input.disputeRound ?? null,
  };
  // Two attempts: the waiting row that blocked the insert can be closed before we read it back.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const id = randomUUID();
    const inserted = await db
      .insert(clientRequests)
      .values({
        id,
        clientId: key.clientId,
        serviceEngagementId: input.engagementId,
        kind: key.kind,
        documentType: key.documentType,
        disputeRound: key.disputeRound,
        status: 'open',
        requestedAt: input.now,
        requestedById: input.requestedById,
        createdAt: input.now,
        updatedAt: input.now,
      })
      .onConflictDoNothing()
      .returning({ id: clientRequests.id });
    if (inserted.length > 0) return { result: 'opened', id: inserted[0].id };

    const [existing] = await db
      .select({ id: clientRequests.id })
      .from(clientRequests)
      .where(and(sameKey(key), waiting()))
      .limit(1);
    if (existing) return { result: 'exists', id: existing.id };
  }
  throw new Error('client request could not be opened or found');
}

/** Marks every matching waiting request fulfilled. Returns how many were closed. */
export async function fulfilRequests(input: {
  clientId: string;
  kind: ClientRequestKind;
  /** Omit to match any document type. */
  documentType?: IdentityDocType | null;
  /** Omit to match any round. */
  disputeRound?: number | null;
  /** Omit to match requests on any engagement of the client. */
  engagementId?: string;
  /** Only requests opened strictly before this moment. */
  requestedBefore?: Date;
  /** The document that fulfils the request; it is linked to the request it closed. */
  documentId?: string;
  /** Omit to match any request; set to close exactly this one. */
  requestId?: string;
  fulfilledByKind: FulfilledByKind;
  now: Date;
}): Promise<number> {
  const conditions: SQL[] = [eq(clientRequests.clientId, input.clientId), eq(clientRequests.kind, input.kind), waiting()];
  if (input.requestId !== undefined) conditions.push(eq(clientRequests.id, input.requestId));
  if (input.documentType !== undefined) {
    conditions.push(input.documentType === null ? isNull(clientRequests.documentType) : eq(clientRequests.documentType, input.documentType));
  }
  if (input.disputeRound !== undefined) {
    conditions.push(input.disputeRound === null ? isNull(clientRequests.disputeRound) : eq(clientRequests.disputeRound, input.disputeRound));
  }
  if (input.engagementId !== undefined) conditions.push(eq(clientRequests.serviceEngagementId, input.engagementId));
  if (input.requestedBefore) conditions.push(lt(clientRequests.requestedAt, input.requestedBefore));

  const rows = await db
    .update(clientRequests)
    .set({ status: 'fulfilled', fulfilledAt: input.now, fulfilledByKind: input.fulfilledByKind, updatedAt: input.now })
    .where(and(...conditions))
    .returning({ id: clientRequests.id });
  if (input.documentId && rows.length > 0) {
    // Only a document not yet linked, and only within this client, so a link is never overwritten.
    await db
      .update(clientIdentityDocuments)
      .set({ clientRequestId: rows[0].id })
      .where(and(
        eq(clientIdentityDocuments.id, input.documentId),
        eq(clientIdentityDocuments.clientId, input.clientId),
        isNull(clientIdentityDocuments.clientRequestId),
      ));
  }
  return rows.length;
}

export type CancellationReason =
  | 'staff'
  | 'agreement_cancelled'
  | 'agreement_expired'
  | 'superseded'
  /** The reminder run found no pending, unexpired agreement left to sign. */
  | 'agreement_no_longer_pending';

/** System cancel of every waiting request of a kind for the client. Returns how many were cancelled. */
export async function cancelWaitingRequests(input: {
  clientId: string;
  kind: ClientRequestKind;
  reason: Exclude<CancellationReason, 'staff'>;
  now: Date;
}): Promise<number> {
  const rows = await db
    .update(clientRequests)
    .set({ status: 'cancelled', cancellationReason: input.reason, updatedAt: input.now })
    .where(and(eq(clientRequests.clientId, input.clientId), eq(clientRequests.kind, input.kind), waiting()))
    .returning({ id: clientRequests.id });
  return rows.length;
}

/** Whether the client was ever asked for this document type (a waiting or fulfilled request). */
export async function hasRequestForType(clientId: string, documentType: IdentityDocType): Promise<boolean> {
  const [row] = await db
    .select({ id: clientRequests.id })
    .from(clientRequests)
    .where(and(
      eq(clientRequests.clientId, clientId),
      eq(clientRequests.kind, 'upload_document'),
      eq(clientRequests.documentType, documentType),
      inArray(clientRequests.status, ['open', 'escalated', 'fulfilled']),
    ))
    .limit(1);
  return Boolean(row);
}

/** Whether the client still has an agreement that can be signed (pending and not past its expiry). */
export async function hasPendingAgreement(clientId: string, now: Date): Promise<boolean> {
  const [row] = await db
    .select({ id: clientAgreements.id })
    .from(clientAgreements)
    .where(and(
      eq(clientAgreements.clientId, clientId),
      eq(clientAgreements.status, 'pending'),
      or(isNull(clientAgreements.expiresAt), gt(clientAgreements.expiresAt, now)),
    ))
    .limit(1);
  return Boolean(row);
}

export type CancelRequestResult = { result: 'cancelled' } | { result: 'not_found' } | { result: 'not_waiting'; status: ClientRequest['status'] };

/** Staff cancel of one waiting request of this client. A request of another client is reported as not found. */
export async function cancelRequest(input: { clientId: string; requestId: string; actorUserId: string; now: Date }): Promise<CancelRequestResult> {
  const cancelled = await db.transaction(async (tx) => {
    const rows = await tx
      .update(clientRequests)
      .set({ status: 'cancelled', cancellationReason: 'staff', updatedAt: input.now })
      .where(and(eq(clientRequests.id, input.requestId), eq(clientRequests.clientId, input.clientId), waiting()))
      .returning({ id: clientRequests.id, kind: clientRequests.kind, documentType: clientRequests.documentType });
    if (rows.length === 0) return false;
    await recordAdminActivity(tx, {
      actorUserId: input.actorUserId,
      action: 'client_request.cancelled',
      subjectType: 'client_record',
      subjectId: input.clientId,
      metadata: { requestId: input.requestId, kind: rows[0].kind, documentType: rows[0].documentType },
    });
    return true;
  });
  if (cancelled) return { result: 'cancelled' };

  const [row] = await db
    .select({ status: clientRequests.status })
    .from(clientRequests)
    .where(and(eq(clientRequests.id, input.requestId), eq(clientRequests.clientId, input.clientId)))
    .limit(1);
  return row ? { result: 'not_waiting', status: row.status } : { result: 'not_found' };
}

export async function listClientRequests(clientId: string): Promise<ClientRequest[]> {
  return db
    .select()
    .from(clientRequests)
    .where(eq(clientRequests.clientId, clientId))
    .orderBy(desc(clientRequests.requestedAt), desc(clientRequests.createdAt));
}

export async function listAcceptedDocumentTypes(clientId: string): Promise<IdentityDocType[]> {
  const rows = await db
    .selectDistinct({ documentType: clientIdentityDocuments.documentType })
    .from(clientIdentityDocuments)
    .where(and(eq(clientIdentityDocuments.clientId, clientId), eq(clientIdentityDocuments.reviewStatus, 'accepted')));
  return rows.map((row) => row.documentType);
}

export async function findEngagementClientId(engagementId: string): Promise<string | null> {
  const [row] = await db
    .select({ clientId: serviceEngagements.clientId })
    .from(serviceEngagements)
    .where(eq(serviceEngagements.id, engagementId))
    .limit(1);
  return row?.clientId ?? null;
}

/** Counts for the client summary and next action. */
export async function loadRequestFacts(clientId: string): Promise<{
  openRequests: number;
  openDocumentRequests: number;
  /** Waiting (open or escalated) requests for a new credit report: the client's re-import is due. */
  openReimportRequests: number;
  rejectedDocuments: number;
}> {
  const waitingByKind = await db
    .select({ kind: clientRequests.kind, total: count() })
    .from(clientRequests)
    .where(and(eq(clientRequests.clientId, clientId), waiting()))
    .groupBy(clientRequests.kind);
  const documents = await db
    .select({
      id: clientIdentityDocuments.id,
      documentType: clientIdentityDocuments.documentType,
      reviewStatus: clientIdentityDocuments.reviewStatus,
      createdAt: clientIdentityDocuments.createdAt,
    })
    .from(clientIdentityDocuments)
    .where(eq(clientIdentityDocuments.clientId, clientId));
  return {
    openRequests: waitingByKind.reduce((sum, row) => sum + Number(row.total), 0),
    openDocumentRequests: Number(waitingByKind.find((row) => row.kind === 'upload_document')?.total ?? 0),
    openReimportRequests: Number(waitingByKind.find((row) => row.kind === 'upload_credit_report')?.total ?? 0),
    rejectedDocuments: countUnresolvedRejections(documents),
  };
}

// ---------------------------------------------------------------------------
// Reminder run (src/lib/client-requests/run-reminders.ts)
// ---------------------------------------------------------------------------

export type ReminderCandidate = Pick<ClientRequest,
  'id' | 'clientId' | 'serviceEngagementId' | 'kind' | 'documentType' | 'disputeRound' | 'status'
  | 'requestedAt' | 'remindersSent' | 'lastReminderAt'> & {
  /** The client's assigned staff member, who gets the escalation task. */
  assignedTo: string | null;
  /** False when any preferences row turns email off or leaves it unset (the email service refuses those too). */
  emailEnabled: boolean;
};

/** One page of open requests, ordered by id, after the `afterId` cursor. */
export async function listOpenRequestsForReminders(input: { afterId: string | null; limit: number }): Promise<ReminderCandidate[]> {
  const conditions: SQL[] = [eq(clientRequests.status, 'open')];
  if (input.afterId) conditions.push(gt(clientRequests.id, input.afterId));
  const rows = await db
    .select({
      id: clientRequests.id,
      clientId: clientRequests.clientId,
      serviceEngagementId: clientRequests.serviceEngagementId,
      kind: clientRequests.kind,
      documentType: clientRequests.documentType,
      disputeRound: clientRequests.disputeRound,
      status: clientRequests.status,
      requestedAt: clientRequests.requestedAt,
      remindersSent: clientRequests.remindersSent,
      lastReminderAt: clientRequests.lastReminderAt,
      assignedTo: clients.assignedTo,
    })
    .from(clientRequests)
    .innerJoin(clients, eq(clients.id, clientRequests.clientId))
    // Archived clients get no reminders or escalations (archived-client policy, ticket 07).
    .where(and(...conditions, isNull(clients.archivedAt)))
    .orderBy(asc(clientRequests.id))
    .limit(input.limit);
  if (rows.length === 0) return [];

  // A separate read, so several preference rows for one client can never duplicate a request in the page.
  const clientIds = [...new Set(rows.map((row) => row.clientId))];
  const disabled = await db
    .select({ clientId: clientNotificationPreferences.clientId })
    .from(clientNotificationPreferences)
    .where(and(
      inArray(clientNotificationPreferences.clientId, clientIds),
      or(eq(clientNotificationPreferences.emailEnabled, false), isNull(clientNotificationPreferences.emailEnabled)),
    ));
  const emailOff = new Set(disabled.map((row) => row.clientId));
  return rows.map((row) => ({ ...row, emailEnabled: !emailOff.has(row.clientId) }));
}

/**
 * Claims reminder `reminderNumber` before it is sent: only one caller can move `reminders_sent` from n - 1 to n
 * while the request is open, so only that caller sends. Returns false when another run got there first or the
 * request closed.
 */
export async function claimReminder(input: { requestId: string; reminderNumber: number; now: Date }): Promise<boolean> {
  const rows = await db
    .update(clientRequests)
    .set({ remindersSent: input.reminderNumber, lastReminderAt: input.now, updatedAt: input.now })
    .where(and(
      eq(clientRequests.id, input.requestId),
      eq(clientRequests.status, 'open'),
      eq(clientRequests.remindersSent, input.reminderNumber - 1),
    ))
    .returning({ id: clientRequests.id });
  return rows.length > 0;
}

/** Undoes a claim whose email was not sent, so the next run retries. It only moves `reminders_sent` back from n. */
export async function releaseReminderClaim(input: { requestId: string; reminderNumber: number; previousLastReminderAt: Date | null }): Promise<boolean> {
  const rows = await db
    .update(clientRequests)
    .set({ remindersSent: input.reminderNumber - 1, lastReminderAt: input.previousLastReminderAt })
    .where(and(eq(clientRequests.id, input.requestId), eq(clientRequests.remindersSent, input.reminderNumber)))
    .returning({ id: clientRequests.id });
  return rows.length > 0;
}

class RequestNoLongerOpen extends Error {}

/**
 * Creates the staff follow-up task and marks the request escalated in one transaction. When the request is no
 * longer open (fulfilled, cancelled or escalated by another run) the task is rolled back and this returns false.
 */
export async function escalateRequest(input: { requestId: string; clientId: string; assigneeId: string | null; title: string; now: Date }): Promise<boolean> {
  try {
    await db.transaction(async (tx) => {
      const taskId = randomUUID();
      await tx.insert(tasks).values({
        id: taskId,
        clientId: input.clientId,
        assigneeId: input.assigneeId,
        createdById: null,
        title: input.title,
        status: 'todo',
        priority: 'high',
        dueDate: input.now,
        visibleToClient: false,
        isBlocking: false,
        createdAt: input.now,
        updatedAt: input.now,
      });
      const rows = await tx
        .update(clientRequests)
        .set({ status: 'escalated', escalatedAt: input.now, escalationTaskId: taskId, updatedAt: input.now })
        .where(and(eq(clientRequests.id, input.requestId), eq(clientRequests.status, 'open')))
        .returning({ id: clientRequests.id });
      if (rows.length === 0) throw new RequestNoLongerOpen();
    });
    return true;
  } catch (error) {
    if (error instanceof RequestNoLongerOpen) return false;
    throw error;
  }
}

/** System cancel of one waiting request. Returns false when it was already closed. */
export async function cancelRequestById(input: { requestId: string; reason: Exclude<CancellationReason, 'staff'>; now: Date }): Promise<boolean> {
  const rows = await db
    .update(clientRequests)
    .set({ status: 'cancelled', cancellationReason: input.reason, updatedAt: input.now })
    .where(and(eq(clientRequests.id, input.requestId), waiting()))
    .returning({ id: clientRequests.id });
  return rows.length > 0;
}

/**
 * Whether a credit report finished importing after `since`, using the same match as the import hook: a report
 * with no engagement counts for any request, a report with an engagement only for that engagement's requests.
 */
export async function hasCreditReportSince(input: { clientId: string; engagementId: string | null; since: Date }): Promise<boolean> {
  const engagementMatch = input.engagementId
    ? or(isNull(creditReports.serviceEngagementId), eq(creditReports.serviceEngagementId, input.engagementId))
    : isNull(creditReports.serviceEngagementId);
  const [row] = await db
    .select({ id: creditReports.id })
    .from(creditReports)
    .where(and(
      eq(creditReports.clientId, input.clientId),
      eq(creditReports.parseStatus, 'completed'),
      gt(creditReports.createdAt, input.since),
      engagementMatch,
    ))
    .limit(1);
  return Boolean(row);
}

// ---------------------------------------------------------------------------
// Re-import requests (opened by the reminder run)
// ---------------------------------------------------------------------------


export type ReimportCandidate = {
  engagementId: string;
  clientId: string;
  /** The highest round with at least one sent dispute. */
  round: number;
  /** The earliest `sent_at` in the round. Rounds have no stored send date of their own. */
  firstSentAt: Date;
  disputesInRound: number;
  responsesInRound: number;
  /**
   * A credit report request exists for this round in any status, so it is never asked for twice.
   * Deliberately includes cancelled requests: a cancelled one blocks reopening for the same round, which
   * avoids reopening it every day after staff cancel it.
   */
  hasRequestForRound: boolean;
};

type RoundStats = { round: number; firstSentAt: Date; total: number; responses: number };

const asDate = (value: unknown) => new Date(value as string | Date);

/**
 * One candidate per active credit restoration engagement that has a sent dispute, paged by engagement id.
 * Only disputes with a `sent_at` and a status outside draft, ready, withdrawn and cancelled count, so draft
 * rounds and taken-back disputes are ignored. Disputes with no engagement (legacy rows) are attributed to the
 * client's one active credit restoration engagement, as post-import billing does; when a client has zero or
 * several, they are ignored and the client is reported in `ambiguousClientIds`.
 */
export async function listReimportCandidates(input: { afterId: string | null; limit: number }): Promise<{
  candidates: ReimportCandidate[];
  engagementsRead: number;
  lastEngagementId: string | null;
  ambiguousClientIds: string[];
}> {
  const engagements = await db
    .select({ id: serviceEngagements.id, clientId: serviceEngagements.clientId })
    .from(serviceEngagements)
    .innerJoin(clients, eq(clients.id, serviceEngagements.clientId))
    .where(and(
      eq(serviceEngagements.status, 'active'),
      eq(serviceEngagements.serviceType, 'credit_restoration'),
      isNull(clients.archivedAt),
      input.afterId ? gt(serviceEngagements.id, input.afterId) : undefined,
    ))
    .orderBy(asc(serviceEngagements.id))
    .limit(input.limit);
  if (engagements.length === 0) return { candidates: [], engagementsRead: 0, lastEngagementId: null, ambiguousClientIds: [] };

  const sentDisputes = (extra: SQL | undefined) => and(
    extra,
    isNotNull(disputes.sentAt),
    or(isNull(disputes.status), notInArray(disputes.status, NOT_SENT_STATUSES)),
  );
  const roundColumn = sql<number>`coalesce(${disputes.round}, 1)`.mapWith(Number);
  const stats = {
    firstSentAt: sql<Date>`min(${disputes.sentAt})`.mapWith(asDate),
    total: count(),
    responses: sql<number>`count(${disputes.responseReceivedAt})`.mapWith(Number),
  };
  const clientIdsOnPage = [...new Set(engagements.map((engagement) => engagement.clientId))];

  // Who each letter went to, so company letters and CFPB complaints can be told apart from bureau rounds.
  const recipient = {
    escalationPath: disputes.escalationPath,
    disputeType: disputes.disputeType,
    methodology: disputes.methodology,
    policyDecision: disputes.policyDecision,
  };
  const linked = await db
    .select({ engagementId: disputes.serviceEngagementId, round: roundColumn, ...recipient, ...stats })
    .from(disputes)
    .where(sentDisputes(inArray(disputes.serviceEngagementId, engagements.map((engagement) => engagement.id))))
    .groupBy(disputes.serviceEngagementId, sql`coalesce(${disputes.round}, 1)`, disputes.escalationPath, disputes.disputeType, disputes.methodology, disputes.policyDecision);

  const unlinked = await db
    .select({ clientId: disputes.clientId, round: roundColumn, ...recipient, ...stats })
    .from(disputes)
    .where(sentDisputes(and(inArray(disputes.clientId, clientIdsOnPage), isNull(disputes.serviceEngagementId))))
    .groupBy(disputes.clientId, sql`coalesce(${disputes.round}, 1)`, disputes.escalationPath, disputes.disputeType, disputes.methodology, disputes.policyDecision);

  // Legacy disputes belong to the client's one active engagement. Count every active engagement, not just this page.
  const unlinkedClientIds = [...new Set(unlinked.map((row) => row.clientId))];
  const activeCounts = unlinkedClientIds.length
    ? await db
        .select({ clientId: serviceEngagements.clientId, total: count() })
        .from(serviceEngagements)
        .where(and(
          inArray(serviceEngagements.clientId, unlinkedClientIds),
          eq(serviceEngagements.serviceType, 'credit_restoration'),
          eq(serviceEngagements.status, 'active'),
        ))
        .groupBy(serviceEngagements.clientId)
    : [];
  const activeCount = new Map(activeCounts.map((row) => [row.clientId, Number(row.total)]));
  const ambiguousClientIds = unlinkedClientIds.filter((clientId) => activeCount.get(clientId) !== 1);
  const engagementByClient = new Map(engagements.map((engagement) => [engagement.clientId, engagement.id]));

  const letters = new Map<string, Array<(typeof linked)[number] | (typeof unlinked)[number]>>();
  const collect = (engagementId: string, row: (typeof linked)[number] | (typeof unlinked)[number]) => {
    letters.set(engagementId, [...(letters.get(engagementId) ?? []), row]);
  };
  const add = (byRound: Map<number, RoundStats>, row: RoundStats) => {
    const current = byRound.get(row.round);
    byRound.set(row.round, current
      ? {
          round: row.round,
          firstSentAt: current.firstSentAt < row.firstSentAt ? current.firstSentAt : row.firstSentAt,
          total: current.total + row.total,
          responses: current.responses + row.responses,
        }
      : row);
  };
  for (const row of linked) if (row.engagementId) collect(row.engagementId, row);
  for (const row of unlinked) {
    const engagementId = engagementByClient.get(row.clientId);
    if (activeCount.get(row.clientId) === 1 && engagementId) collect(engagementId, row);
  }

  const latest = new Map<string, RoundStats>();
  for (const [engagementId, rows] of letters) {
    const byRound = new Map<number, RoundStats>();
    for (const row of roundLetters(rows)) add(byRound, row);
    for (const row of byRound.values()) {
      const current = latest.get(engagementId);
      if (!current || row.round > current.round) latest.set(engagementId, row);
    }
  }
  const clientIds = [...new Set(engagements.filter((engagement) => latest.has(engagement.id)).map((engagement) => engagement.clientId))];
  const asked = clientIds.length
    ? await db
        .select({ clientId: clientRequests.clientId, disputeRound: clientRequests.disputeRound })
        .from(clientRequests)
        .where(and(inArray(clientRequests.clientId, clientIds), eq(clientRequests.kind, 'upload_credit_report'), isNotNull(clientRequests.disputeRound)))
    : [];
  const askedKeys = new Set(asked.map((row) => `${row.clientId}:${row.disputeRound}`));

  const candidates: ReimportCandidate[] = [];
  for (const engagement of engagements) {
    const row = latest.get(engagement.id);
    if (!row) continue;
    candidates.push({
      engagementId: engagement.id,
      clientId: engagement.clientId,
      round: row.round,
      firstSentAt: row.firstSentAt,
      disputesInRound: row.total,
      responsesInRound: row.responses,
      hasRequestForRound: askedKeys.has(`${engagement.clientId}:${row.round}`),
    });
  }
  return { candidates, engagementsRead: engagements.length, lastEngagementId: engagements[engagements.length - 1].id, ambiguousClientIds };
}
