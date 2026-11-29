import { randomUUID } from 'crypto';
import { and, count, desc, eq, inArray, isNull, lt, sql, type SQL } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  clientIdentityDocuments,
  clientRequests,
  serviceEngagements,
  type ClientRequest,
  type ClientRequestKind,
  type IdentityDocType,
} from '@/db/schema';
import { recordAdminActivity } from '@/lib/admin-activity';
import { countUnresolvedRejections } from '@/lib/client-requests/rules';

/** Statuses of a request the client still owes. Escalated requests are still waiting. */
export const WAITING_STATUSES = ['open', 'escalated'] as const;

export type FulfilledByKind = 'client' | 'staff' | 'system';

const waiting = () => inArray(clientRequests.status, [...WAITING_STATUSES]);

/** Matches the partial unique index key exactly: null document type and dispute round compare as '' and 0. */
function sameKey(input: { clientId: string; kind: ClientRequestKind; documentType: IdentityDocType | null; disputeRound: number | null }): SQL {
  return and(
    eq(clientRequests.clientId, input.clientId),
    eq(clientRequests.kind, input.kind),
    sql`coalesce(${clientRequests.documentType}::text, '') = ${input.documentType ?? ''}`,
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
  fulfilledByKind: FulfilledByKind;
  now: Date;
}): Promise<number> {
  const conditions: SQL[] = [eq(clientRequests.clientId, input.clientId), eq(clientRequests.kind, input.kind), waiting()];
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
  return rows.length;
}

export type CancelRequestResult = { result: 'cancelled' } | { result: 'not_found' } | { result: 'not_waiting'; status: ClientRequest['status'] };

/** Staff cancel of one waiting request of this client. A request of another client is reported as not found. */
export async function cancelRequest(input: { clientId: string; requestId: string; actorUserId: string; now: Date }): Promise<CancelRequestResult> {
  const cancelled = await db.transaction(async (tx) => {
    const rows = await tx
      .update(clientRequests)
      .set({ status: 'cancelled', updatedAt: input.now })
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
  rejectedDocuments: number;
}> {
  const waitingByKind = await db
    .select({ kind: clientRequests.kind, total: count() })
    .from(clientRequests)
    .where(and(eq(clientRequests.clientId, clientId), waiting()))
    .groupBy(clientRequests.kind);
  const documents = await db
    .select({
      documentType: clientIdentityDocuments.documentType,
      reviewStatus: clientIdentityDocuments.reviewStatus,
      createdAt: clientIdentityDocuments.createdAt,
    })
    .from(clientIdentityDocuments)
    .where(eq(clientIdentityDocuments.clientId, clientId));
  return {
    openRequests: waitingByKind.reduce((sum, row) => sum + Number(row.total), 0),
    openDocumentRequests: Number(waitingByKind.find((row) => row.kind === 'upload_document')?.total ?? 0),
    rejectedDocuments: countUnresolvedRejections(documents),
  };
}
