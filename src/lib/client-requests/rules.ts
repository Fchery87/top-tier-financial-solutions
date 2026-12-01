import type { ClientRequestKind, ClientRequestStatus, DocumentReviewStatus, IdentityDocType } from '@/db/schema';
import { documentTypeLabel } from '@/lib/client-documents/review-rules';

/** The documents the derived Compliance Gate checks need (identity document and proof of address). */
export const REQUIRED_DOCUMENT_TYPES: readonly IdentityDocType[] = ['government_id', 'proof_of_address'];

/** Required document types the client has not yet had accepted, in gate order. */
export function requiredDocumentsToRequest(acceptedTypes: readonly IdentityDocType[]): IdentityDocType[] {
  const accepted = new Set(acceptedTypes);
  return REQUIRED_DOCUMENT_TYPES.filter((type) => !accepted.has(type));
}

/**
 * Whether rejecting a document should (re)open a request for its type. Never when an accepted document of
 * that type is still on file. Otherwise only for a required type, or a type the client was asked for before.
 */
export function shouldRequestAfterRejection(input: {
  documentType: IdentityDocType;
  acceptedTypes: readonly IdentityDocType[];
  hadRequestForType: boolean;
}): boolean {
  if (input.acceptedTypes.includes(input.documentType)) return false;
  return REQUIRED_DOCUMENT_TYPES.includes(input.documentType) || input.hadRequestForType;
}

type DocumentRow = { id: string; documentType: IdentityDocType; reviewStatus: DocumentReviewStatus; createdAt: Date | null };

/** Orders uploads by time, then id, so equal or missing timestamps still give one newest document. */
function isNewer(other: DocumentRow, row: DocumentRow): boolean {
  const otherTime = other.createdAt?.getTime() ?? 0;
  const rowTime = row.createdAt?.getTime() ?? 0;
  return otherTime !== rowTime ? otherTime > rowTime : other.id > row.id;
}

/**
 * Rejected documents still waiting for a replacement: a rejection stops counting once a newer
 * document of the same type has been uploaded, whatever that upload's own review status is.
 * At most one rejection per type counts.
 */
export function countUnresolvedRejections(documents: readonly DocumentRow[]): number {
  return documents.filter((row) => row.reviewStatus === 'rejected'
    && !documents.some((other) => other.id !== row.id && other.documentType === row.documentType && isNewer(other, row))).length;
}

/** Reminder emails go out this many calendar days after `requested_at`. */
export const REMINDER_DAYS = [2, 5, 10] as const;
/** Days after the last reminder before the request is escalated to staff. */
export const ESCALATE_AFTER_LAST_REMINDER_DAYS = 3;
const DAY = 24 * 3600_000;
/**
 * Backstop: a request still open this many days after it was opened escalates whatever reminders went out, so a
 * client whose emails keep failing still reaches staff. It is 3 days after the last scheduled reminder (day 13).
 */
export const ESCALATE_BY_DAYS = REMINDER_DAYS[REMINDER_DAYS.length - 1] + ESCALATE_AFTER_LAST_REMINDER_DAYS;

export type ReminderDecision =
  | { action: 'send_reminder'; reminderNumber: 1 | 2 | 3 }
  | { action: 'escalate' }
  | { action: 'none' };

/**
 * What the daily run does with one request. At most one reminder per run, so a missed day never sends two.
 * Clients with email turned off get no reminders; their requests escalate on the first reminder day.
 * Every open request escalates by day 13 at the latest, even when reminders failed to send.
 */
export function decideReminder(input: {
  requestedAt: Date;
  remindersSent: number;
  lastReminderAt: Date | null;
  status: ClientRequestStatus;
  emailEnabled: boolean;
  now: Date;
}): ReminderDecision {
  if (input.status !== 'open') return { action: 'none' };
  const elapsed = input.now.getTime() - input.requestedAt.getTime();
  if (!input.emailEnabled) return elapsed >= REMINDER_DAYS[0] * DAY ? { action: 'escalate' } : { action: 'none' };
  if (elapsed >= ESCALATE_BY_DAYS * DAY) return { action: 'escalate' };

  if (input.remindersSent < REMINDER_DAYS.length) {
    const due = REMINDER_DAYS[input.remindersSent] * DAY;
    return elapsed >= due
      ? { action: 'send_reminder', reminderNumber: (input.remindersSent + 1) as 1 | 2 | 3 }
      : { action: 'none' };
  }

  const last = input.lastReminderAt ?? new Date(input.requestedAt.getTime() + REMINDER_DAYS[REMINDER_DAYS.length - 1] * DAY);
  return input.now.getTime() - last.getTime() >= ESCALATE_AFTER_LAST_REMINDER_DAYS * DAY
    ? { action: 'escalate' }
    : { action: 'none' };
}

type RequestShape = { kind: ClientRequestKind; documentType: IdentityDocType | null; disputeRound: number | null };

/**
 * Title of the staff task created on escalation. The task is linked to the client, so the title carries no
 * name: client names are encrypted at rest and task titles are not.
 */
export function escalationTaskTitle(request: RequestShape): string {
  switch (request.kind) {
    case 'sign_agreement':
      return 'Follow up: client has not signed the agreement';
    case 'upload_document':
      return `Follow up: client has not uploaded ${request.documentType ? documentTypeLabel(request.documentType) : 'document'}`;
    case 'upload_credit_report':
      return request.disputeRound
        ? `Pull this client's credit report (round ${request.disputeRound})`
        : "Pull this client's credit report";
  }
}

/** What the reminder email asks the client to do. Fixed wording, never personal data. */
export function requestLabel(request: Pick<RequestShape, 'kind' | 'documentType'>): string {
  switch (request.kind) {
    case 'sign_agreement':
      return 'sign your service agreement';
    case 'upload_document':
      return `upload your ${request.documentType ? documentTypeLabel(request.documentType) : 'document'}`;
    case 'upload_credit_report':
      return 'upload an updated credit report';
  }
}

/** Days after a dispute round is first sent before the client is asked for a fresh credit report. */
export const REIMPORT_AFTER_DAYS = 35;
/**
 * Safety cap: a round first sent longer ago than this never gets a request from the reminder run. It keeps the
 * first production run from emailing every client with an old, long-finished round (the stale backlog).
 */
export const REIMPORT_MAX_AGE_DAYS = 120;

/**
 * Whether to ask for a new credit report for a sent dispute round: 35 days after it was first sent, or as soon
 * as every dispute in it has a response. Never twice for one round, never for an empty round, never when a
 * credit report was already imported after the round was first sent, and never for a round first sent more
 * than `REIMPORT_MAX_AGE_DAYS` ago.
 *
 * `reportImportedSinceFirstSent` costs a query, so a caller may first decide with `false` and look it up only
 * when that says `open`: the answer can only turn `open` into `none`.
 */
export function decideReimportRequest(input: {
  round: number;
  firstSentAt: Date;
  disputesInRound: number;
  responsesInRound: number;
  hasRequestForRound: boolean;
  reportImportedSinceFirstSent: boolean;
  now: Date;
}): { action: 'open'; round: number } | { action: 'none' } {
  if (input.hasRequestForRound || input.disputesInRound === 0 || input.reportImportedSinceFirstSent) return { action: 'none' };
  const age = input.now.getTime() - input.firstSentAt.getTime();
  if (age > REIMPORT_MAX_AGE_DAYS * 86400_000) return { action: 'none' };
  const allIn = input.responsesInRound >= input.disputesInRound;
  const due = age >= REIMPORT_AFTER_DAYS * 86400_000;
  return allIn || due ? { action: 'open', round: input.round } : { action: 'none' };
}
