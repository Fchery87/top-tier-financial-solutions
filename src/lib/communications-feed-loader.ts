import { and, desc, eq, gte, inArray, isNotNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db } from '@/db/client';
import {
  clientAgreements, clientIdentityDocuments, clientNotes, clientRequests, emailSendLog, messages, messageThreads,
  type IdentityDocType,
} from '@/db/schema';
import { documentTypeLabel } from '@/lib/client-documents/review-rules';
import { readOptionalText, UNREADABLE_MESSAGE_TEXT, UNREADABLE_NOTE_TEXT } from '@/lib/db-encryption';
import {
  mergeFeed, sameInstantRule, toPreview, type FeedCursor, type FeedEntry, type FeedKind, type FeedPage,
} from '@/lib/communications-feed';

export interface FeedLoadOptions {
  limit: number;
  /** Return only entries strictly older than this (time, id) position. */
  before: FeedCursor | null;
  /** Message subjects and previews are only included for viewers who may read messages (messages:read). */
  includeMessageText?: boolean;
}

const sentenceCase = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1);
const typeLabel = (type: IdentityDocType | null): string => documentTypeLabel(type ?? 'other');

function entry(
  clientId: string, id: string, at: Date | null, kind: FeedKind, title: string, detail: string | null, tab: string,
): FeedEntry | null {
  if (!at) return null;
  return { id, at: at.toISOString(), kind, title, detail, href: `/workspace/clients/${clientId}/${tab}` };
}

const present = (entries: Array<FeedEntry | null>): FeedEntry[] => entries.filter((e): e is FeedEntry => e !== null);

/** A timestamp column selected generically; mapWith applies the column's own decoding so the value is a Date. */
const timeOf = (column: PgColumn) => sql`${column}`.mapWith((value: unknown) => column.mapFromDriverValue(value) as Date | null);

/** Newest first at millisecond resolution (Postgres keeps microseconds, JS dates do not), then by row id. */
const orderMs = (column: PgColumn) => sql`date_trunc('milliseconds', ${column}) desc`;

/**
 * Every source query is scoped by the client id, selects only the columns it needs, is ordered (time, id) newest first
 * and is cut at `take` rows. The cursor is the compound (time, entry id) of the last entry shown, applied strictly, so
 * paging always makes progress however many entries share one timestamp. The time comparison is done on whole
 * milliseconds (`col >= ms AND col < ms + 1ms` for the cursor's own instant) so microsecond parts cannot cause a
 * row to be skipped or repeated. Row ids are compared as text; ids here are UUIDs, whose order is the same in the
 * database and in JavaScript.
 */
export async function loadCommunicationsFeed(clientId: string, options: FeedLoadOptions): Promise<FeedPage> {
  const { limit, before, includeMessageText = false } = options;
  const take = limit + 1;

  /** The "older than the cursor" condition for a source whose entry ids start with `<prefix>:`. */
  const olderThan = (column: PgColumn, idColumn: PgColumn, prefix: string): SQL | undefined => {
    if (!before) return undefined;
    const rule = sameInstantRule(prefix, before);
    const older = lt(column, before.at);
    if (rule === 'none') return older;
    const sameInstant = and(gte(column, before.at), lt(column, new Date(before.at.getTime() + 1)));
    return rule === 'all' ? or(older, sameInstant) : or(older, and(sameInstant, lt(idColumn, rule.rowIdBelow)));
  };

  const portalMessages = async (): Promise<FeedEntry[]> => {
    const rows = await db
      .select({ id: messages.id, senderType: messages.senderType, content: messages.content, createdAt: messages.createdAt, subject: messageThreads.subject })
      .from(messages)
      .innerJoin(messageThreads, eq(messages.threadId, messageThreads.id))
      .where(and(eq(messageThreads.clientId, clientId), olderThan(messages.createdAt, messages.id, 'message')))
      .orderBy(orderMs(messages.createdAt), desc(messages.id))
      .limit(take);
    return present(rows.map((row) => {
      const fromClient = row.senderType === 'client';
      const fallback = fromClient ? 'Message from client' : 'Message to client';
      let detail: string | null = null;
      if (includeMessageText) {
        const readable = readOptionalText(row.content);
        detail = readable.unreadable ? UNREADABLE_MESSAGE_TEXT : toPreview(readable.value) || null;
      }
      return entry(
        clientId, `message:${row.id}`, row.createdAt, fromClient ? 'message_in' : 'message_out',
        includeMessageText ? toPreview(row.subject) || fallback : fallback,
        detail,
        'messages',
      );
    }));
  };

  const sentEmails = async (): Promise<FeedEntry[]> => {
    const rows = await db
      .select({ id: emailSendLog.id, subject: emailSendLog.subject, status: emailSendLog.status, createdAt: emailSendLog.createdAt })
      .from(emailSendLog)
      .where(and(eq(emailSendLog.clientId, clientId), olderThan(emailSendLog.createdAt, emailSendLog.id, 'email')))
      .orderBy(orderMs(emailSendLog.createdAt), desc(emailSendLog.id))
      .limit(take);
    return present(rows.map((row) =>
      entry(clientId, `email:${row.id}`, row.createdAt, 'email', toPreview(row.subject) || 'Email', row.status ? `Status: ${row.status}` : null, 'messages')));
  };

  // One query per request event, each ordered and bounded on its own timestamp column.
  const requestEvents = async (prefix: string, column: PgColumn, extra?: SQL) =>
    db
      .select({ id: clientRequests.id, kind: clientRequests.kind, documentType: clientRequests.documentType, reminders: clientRequests.remindersSent, at: timeOf(column) })
      .from(clientRequests)
      .where(and(eq(clientRequests.clientId, clientId), extra, olderThan(column, clientRequests.id, prefix)))
      .orderBy(orderMs(column), desc(clientRequests.id))
      .limit(take);

  const requests = async (): Promise<FeedEntry[]> => {
    const [opened, reminded, escalated, fulfilled, cancelled] = await Promise.all([
      requestEvents('request-opened', clientRequests.requestedAt),
      // last_reminder_at holds only the latest reminder, so there is one "reminded" entry per request.
      requestEvents('request-reminded', clientRequests.lastReminderAt, isNotNull(clientRequests.lastReminderAt)),
      requestEvents('request-escalated', clientRequests.escalatedAt, isNotNull(clientRequests.escalatedAt)),
      requestEvents('request-fulfilled', clientRequests.fulfilledAt, and(isNotNull(clientRequests.fulfilledAt), eq(clientRequests.status, 'fulfilled'))),
      // There is no cancelled_at column, so a cancelled request is dated by updated_at.
      requestEvents('request-cancelled', clientRequests.updatedAt, eq(clientRequests.status, 'cancelled')),
    ]);
    const what = (row: { kind: string; documentType: IdentityDocType | null }) =>
      row.kind === 'sign_agreement' ? 'agreement signature'
        : row.kind === 'upload_credit_report' ? 'credit report'
          : typeLabel(row.documentType);
    const tab = (kind: string) => (kind === 'upload_document' ? 'documents' : 'overview');
    type Row = (typeof opened)[number];
    const map = (rows: Row[], prefix: string, text: (r: Row) => string, detail?: (r: Row) => string | null) =>
      rows.map((r) => entry(clientId, `${prefix}:${r.id}`, r.at, 'request', sentenceCase(text(r)), detail?.(r) ?? null, tab(r.kind)));
    return present([
      ...map(opened, 'request-opened', (r) => `${what(r)} requested`),
      ...map(reminded, 'request-reminded', (r) => `${what(r)} reminder sent`, (r) => `Reminders sent: ${r.reminders}`),
      ...map(escalated, 'request-escalated', (r) => `${what(r)} request escalated to staff`),
      ...map(fulfilled, 'request-fulfilled', (r) => `${what(r)} request fulfilled`),
      ...map(cancelled, 'request-cancelled', (r) => `${what(r)} request cancelled`),
    ]);
  };

  const agreementRows = async (prefix: string, column: PgColumn) =>
    db
      .select({ id: clientAgreements.id, at: timeOf(column) })
      .from(clientAgreements)
      .where(and(eq(clientAgreements.clientId, clientId), isNotNull(column), olderThan(column, clientAgreements.id, prefix)))
      .orderBy(orderMs(column), desc(clientAgreements.id))
      .limit(take);

  // Agreement events are visible to clients:read viewers; Overview already shows the signed-agreement fact under that capability.
  const agreements = async (): Promise<FeedEntry[]> => {
    const [sent, signed] = await Promise.all([
      agreementRows('agreement-sent', clientAgreements.sentAt),
      agreementRows('agreement-signed', clientAgreements.signedAt),
    ]);
    return present([
      ...sent.map((r) => entry(clientId, `agreement-sent:${r.id}`, r.at, 'agreement', 'Agreement sent for signature', null, 'overview')),
      ...signed.map((r) => entry(clientId, `agreement-signed:${r.id}`, r.at, 'agreement', 'Agreement signed', null, 'overview')),
    ]);
  };

  const documentRows = async (prefix: string, column: PgColumn, extra?: SQL) =>
    db
      .select({ id: clientIdentityDocuments.id, documentType: clientIdentityDocuments.documentType, reviewStatus: clientIdentityDocuments.reviewStatus, uploadedByKind: clientIdentityDocuments.uploadedByKind, at: timeOf(column) })
      .from(clientIdentityDocuments)
      .where(and(eq(clientIdentityDocuments.clientId, clientId), extra, olderThan(column, clientIdentityDocuments.id, prefix)))
      .orderBy(orderMs(column), desc(clientIdentityDocuments.id))
      .limit(take);

  // File names and storage locations are never selected: only the document type and the review outcome.
  const documents = async (): Promise<FeedEntry[]> => {
    const [uploaded, reviewed] = await Promise.all([
      documentRows('document-uploaded', clientIdentityDocuments.createdAt),
      documentRows('document-reviewed', clientIdentityDocuments.reviewedAt, and(isNotNull(clientIdentityDocuments.reviewedAt), inArray(clientIdentityDocuments.reviewStatus, ['accepted', 'rejected']))),
    ]);
    return present([
      ...uploaded.map((r) => entry(clientId, `document-uploaded:${r.id}`, r.at, 'document', sentenceCase(`${typeLabel(r.documentType)} uploaded`), r.uploadedByKind === 'client' ? 'Uploaded by the client' : 'Uploaded by staff', 'documents')),
      ...reviewed.map((r) => entry(clientId, `document-reviewed:${r.id}`, r.at, 'document', sentenceCase(`${typeLabel(r.documentType)} ${r.reviewStatus === 'rejected' ? 'rejected' : 'accepted'}`), null, 'documents')),
    ]);
  };

  // The Notes tab and GET /api/workspace/notes both need clients:read, the same capability the feed needs.
  const notes = async (): Promise<FeedEntry[]> => {
    const rows = await db
      .select({ id: clientNotes.id, content: clientNotes.content, createdAt: clientNotes.createdAt })
      .from(clientNotes)
      .where(and(eq(clientNotes.clientId, clientId), olderThan(clientNotes.createdAt, clientNotes.id, 'note')))
      .orderBy(orderMs(clientNotes.createdAt), desc(clientNotes.id))
      .limit(take);
    return present(rows.map((row) => {
      const readable = readOptionalText(row.content);
      const title = readable.unreadable
        ? UNREADABLE_NOTE_TEXT
        : toPreview(readable.value, { firstLineOnly: true }) || 'Note added';
      return entry(clientId, `note:${row.id}`, row.createdAt, 'note', title, null, 'notes');
    }));
  };

  const sources = await Promise.all([portalMessages(), sentEmails(), requests(), agreements(), documents(), notes()]);
  return mergeFeed(sources, limit);
}
