import { and, desc, eq, inArray, isNotNull, lte, type SQL } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  clientAgreements, clientIdentityDocuments, clientNotes, clientRequests, emailSendLog, messages, messageThreads,
} from '@/db/schema';
import { mergeFeed, toPreview, type FeedEntry, type FeedKind, type FeedPage } from '@/lib/communications-feed';

export interface FeedLoadOptions {
  limit: number;
  before: Date | null;
  /** Message subjects and previews are only included for viewers who may read messages (messages:read). */
  includeMessageText?: boolean;
}

const humanize = (value: string | null | undefined): string => (value ? value.replace(/_/g, ' ') : 'document');
const sentenceCase = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1);

function entry(
  clientId: string, id: string, at: Date | null, kind: FeedKind, title: string, detail: string | null, tab: string,
): FeedEntry | null {
  if (!at) return null;
  return { id, at: at.toISOString(), kind, title, detail, href: `/workspace/clients/${clientId}/${tab}` };
}

const present = (entries: Array<FeedEntry | null>): FeedEntry[] => entries.filter((e): e is FeedEntry => e !== null);

/**
 * Every source query is scoped by the client id, selects only the columns it needs, is ordered newest first and is
 * cut at `take` rows. `<= before` (not `<`) keeps rows that share the cursor's timestamp from being skipped between
 * pages; the browser drops the resulting repeats by entry id.
 */
export async function loadCommunicationsFeed(clientId: string, options: FeedLoadOptions): Promise<FeedPage> {
  const { limit, before, includeMessageText = false } = options;
  const take = limit + 1;
  const upTo = (column: Parameters<typeof lte>[0]): SQL | undefined => (before ? lte(column, before) : undefined);

  const portalMessages = async (): Promise<FeedEntry[]> => {
    const rows = await db
      .select({ id: messages.id, senderType: messages.senderType, content: messages.content, createdAt: messages.createdAt, subject: messageThreads.subject })
      .from(messages)
      .innerJoin(messageThreads, eq(messages.threadId, messageThreads.id))
      .where(and(eq(messageThreads.clientId, clientId), upTo(messages.createdAt)))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(take);
    return present(rows.map((row) => {
      const fromClient = row.senderType === 'client';
      const fallback = fromClient ? 'Message from client' : 'Message to client';
      return entry(
        clientId, `message:${row.id}`, row.createdAt, fromClient ? 'message_in' : 'message_out',
        includeMessageText ? toPreview(row.subject) || fallback : fallback,
        includeMessageText ? toPreview(row.content) || null : null,
        'messages',
      );
    }));
  };

  const sentEmails = async (): Promise<FeedEntry[]> => {
    const rows = await db
      .select({ id: emailSendLog.id, subject: emailSendLog.subject, status: emailSendLog.status, createdAt: emailSendLog.createdAt })
      .from(emailSendLog)
      .where(and(eq(emailSendLog.clientId, clientId), upTo(emailSendLog.createdAt)))
      .orderBy(desc(emailSendLog.createdAt), desc(emailSendLog.id))
      .limit(take);
    return present(rows.map((row) =>
      entry(clientId, `email:${row.id}`, row.createdAt, 'email', toPreview(row.subject) || 'Email', row.status ? `Status: ${row.status}` : null, 'messages')));
  };

  const requestRows = async (column: typeof clientRequests.requestedAt | typeof clientRequests.fulfilledAt | typeof clientRequests.updatedAt, extra?: SQL) =>
    db
      .select({ id: clientRequests.id, kind: clientRequests.kind, documentType: clientRequests.documentType, at: column })
      .from(clientRequests)
      .where(and(eq(clientRequests.clientId, clientId), extra, upTo(column)))
      .orderBy(desc(column), desc(clientRequests.id))
      .limit(take);

  const requests = async (): Promise<FeedEntry[]> => {
    const [opened, fulfilled, cancelled] = await Promise.all([
      requestRows(clientRequests.requestedAt),
      requestRows(clientRequests.fulfilledAt, and(isNotNull(clientRequests.fulfilledAt), eq(clientRequests.status, 'fulfilled'))),
      requestRows(clientRequests.updatedAt, eq(clientRequests.status, 'cancelled')),
    ]);
    const what = (row: { kind: string; documentType: string | null }) =>
      row.kind === 'sign_agreement' ? 'agreement signature'
        : row.kind === 'upload_credit_report' ? 'credit report'
          : `${humanize(row.documentType)} document`;
    return present([
      ...opened.map((r) => entry(clientId, `request-opened:${r.id}`, r.at, 'request', sentenceCase(`${what(r)} requested`), null, r.kind === 'upload_document' ? 'documents' : 'overview')),
      ...fulfilled.map((r) => entry(clientId, `request-fulfilled:${r.id}`, r.at, 'request', sentenceCase(`${what(r)} request fulfilled`), null, r.kind === 'upload_document' ? 'documents' : 'overview')),
      ...cancelled.map((r) => entry(clientId, `request-cancelled:${r.id}`, r.at, 'request', sentenceCase(`${what(r)} request cancelled`), null, r.kind === 'upload_document' ? 'documents' : 'overview')),
    ]);
  };

  const agreementRows = async (column: typeof clientAgreements.sentAt | typeof clientAgreements.signedAt) =>
    db
      .select({ id: clientAgreements.id, at: column })
      .from(clientAgreements)
      .where(and(eq(clientAgreements.clientId, clientId), isNotNull(column), upTo(column)))
      .orderBy(desc(column), desc(clientAgreements.id))
      .limit(take);

  const agreements = async (): Promise<FeedEntry[]> => {
    const [sent, signed] = await Promise.all([agreementRows(clientAgreements.sentAt), agreementRows(clientAgreements.signedAt)]);
    return present([
      ...sent.map((r) => entry(clientId, `agreement-sent:${r.id}`, r.at, 'agreement', 'Agreement sent for signature', null, 'overview')),
      ...signed.map((r) => entry(clientId, `agreement-signed:${r.id}`, r.at, 'agreement', 'Agreement signed', null, 'overview')),
    ]);
  };

  const documentRows = async (column: typeof clientIdentityDocuments.createdAt | typeof clientIdentityDocuments.reviewedAt, extra?: SQL) =>
    db
      .select({ id: clientIdentityDocuments.id, documentType: clientIdentityDocuments.documentType, reviewStatus: clientIdentityDocuments.reviewStatus, uploadedByKind: clientIdentityDocuments.uploadedByKind, at: column })
      .from(clientIdentityDocuments)
      .where(and(eq(clientIdentityDocuments.clientId, clientId), extra, upTo(column)))
      .orderBy(desc(column), desc(clientIdentityDocuments.id))
      .limit(take);

  // File names and storage locations are never selected: only the document type and the review outcome.
  const documents = async (): Promise<FeedEntry[]> => {
    const [uploaded, reviewed] = await Promise.all([
      documentRows(clientIdentityDocuments.createdAt),
      documentRows(clientIdentityDocuments.reviewedAt, and(isNotNull(clientIdentityDocuments.reviewedAt), inArray(clientIdentityDocuments.reviewStatus, ['accepted', 'rejected']))),
    ]);
    return present([
      ...uploaded.map((r) => entry(clientId, `document-uploaded:${r.id}`, r.at, 'document', sentenceCase(`${humanize(r.documentType)} uploaded`), r.uploadedByKind === 'client' ? 'Uploaded by the client' : 'Uploaded by staff', 'documents')),
      ...reviewed.map((r) => entry(clientId, `document-reviewed:${r.id}`, r.at, 'document', sentenceCase(`${humanize(r.documentType)} ${r.reviewStatus === 'rejected' ? 'rejected' : 'accepted'}`), null, 'documents')),
    ]);
  };

  // The Notes tab and GET /api/workspace/notes both need clients:read, the same capability the feed needs.
  const notes = async (): Promise<FeedEntry[]> => {
    const rows = await db
      .select({ id: clientNotes.id, content: clientNotes.content, createdAt: clientNotes.createdAt })
      .from(clientNotes)
      .where(and(eq(clientNotes.clientId, clientId), upTo(clientNotes.createdAt)))
      .orderBy(desc(clientNotes.createdAt), desc(clientNotes.id))
      .limit(take);
    return present(rows.map((row) =>
      entry(clientId, `note:${row.id}`, row.createdAt, 'note', toPreview(row.content, { firstLineOnly: true }) || 'Note added', null, 'notes')));
  };

  const sources = await Promise.all([portalMessages(), sentEmails(), requests(), agreements(), documents(), notes()]);
  return mergeFeed(sources, limit);
}
