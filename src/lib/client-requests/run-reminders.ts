import { getTemplateByTrigger, sendAutomatedEmail } from '@/lib/email-service';
import { decideReimportRequest, decideReminder, escalationTaskTitle, requestLabel } from '@/lib/client-requests/rules';
import {
  cancelRequestById,
  claimReminder,
  escalateRequest,
  fulfilRequests,
  hasCreditReportSince,
  hasPendingAgreement,
  listAcceptedDocumentTypes,
  listOpenRequestsForReminders,
  listReimportCandidates,
  openRequest,
  releaseReminderClaim,
  type ReminderCandidate,
} from '@/lib/client-requests/store';
import { logServerEvent } from '@/lib/server-logger';

/** Open requests read per page. */
export const REMINDER_BATCH_SIZE = 200;
/** Upper bound per run; anything past it is picked up by the next daily run. */
export const MAX_REQUESTS_PER_RUN = 5000;
/** No new request is acted on after this much wall-clock time, so the run ends inside the route's `maxDuration`. */
export const RUN_TIME_BUDGET_MS = 50_000;

/** `deferred` counts open requests seen after the time budget ran out; the next run picks them up. */
export type ReminderRunResult = { reminded: number; escalated: number; opened: number; failed: number; deferred: number; skippedAmbiguous: number };

type Outcome = 'reminded' | 'escalated' | 'failed' | 'none';

/**
 * The daily reminder run. Each open request gets at most one action: a reminder email, an escalation to staff,
 * or a close when it no longer applies. One request's failure is logged and counted and never stops the rest.
 * Only a failure to load requests at all propagates, so the route can return 500.
 */
export async function runClientReminders(
  now: Date,
  options: { clock?: () => number } = {},
): Promise<ReminderRunResult> {
  const clock = options.clock ?? Date.now;
  const deadline = clock() + RUN_TIME_BUDGET_MS;
  const result: ReminderRunResult = { reminded: 0, escalated: 0, opened: 0, failed: 0, deferred: 0, skippedAmbiguous: 0 };
  // Without a usable template no email can go out, so every request is handled as if the client had email off:
  // nothing is claimed or sent, and due requests escalate to staff from day 2 instead of stalling.
  const canEmail = await reminderTemplateUsable();
  let afterId: string | null = null;
  let seen = 0;

  while (seen < MAX_REQUESTS_PER_RUN) {
    const page: ReminderCandidate[] = await listOpenRequestsForReminders({ afterId, limit: REMINDER_BATCH_SIZE });
    for (const request of page) {
      if (clock() >= deadline) {
        result.deferred += 1;
        continue;
      }
      const outcome = await processRequest(canEmail ? request : { ...request, emailEnabled: false }, now);
      if (outcome !== 'none') result[outcome] += 1;
    }
    seen += page.length;
    if (page.length < REMINDER_BATCH_SIZE) break;
    afterId = page[page.length - 1].id;
  }

  await openReimportRequests(now, deadline, clock, result);
  return result;
}

/**
 * Asks clients with a due dispute round for a new credit report. Opening never emails: the request is picked up
 * by the reminder schedule on later runs. Idempotent through the one-waiting-request index plus the any-status
 * check per round. A failure on one client, or on loading candidates, is logged and counted in `failed`
 * without discarding the reminder results already gathered.
 */
async function openReimportRequests(now: Date, deadline: number, clock: () => number, result: ReminderRunResult): Promise<void> {
  let afterId: string | null = null;
  let seen = 0;
  const ambiguousClients = new Set<string>();
  while (seen < MAX_REQUESTS_PER_RUN && clock() < deadline) {
    let page: Awaited<ReturnType<typeof listReimportCandidates>>;
    try {
      page = await listReimportCandidates({ afterId, limit: REMINDER_BATCH_SIZE });
    } catch (error) {
      logServerEvent({ level: 'error', event: 'client_requests.reimport.load_failed', error });
      result.failed += 1;
      return;
    }
    for (const clientId of page.ambiguousClientIds) ambiguousClients.add(clientId);
    result.skippedAmbiguous = ambiguousClients.size;
    for (const candidate of page.candidates) {
      if (clock() >= deadline) return;
      try {
        // Decide on timing first; only a round that is due costs the "report already imported" query.
        const timing = decideReimportRequest({ ...candidate, reportImportedSinceFirstSent: false, now });
        if (timing.action !== 'open') continue;
        const reportImportedSinceFirstSent = await hasCreditReportSince({
          clientId: candidate.clientId,
          engagementId: candidate.engagementId,
          since: candidate.firstSentAt,
        });
        const decision = decideReimportRequest({ ...candidate, reportImportedSinceFirstSent, now });
        if (decision.action !== 'open') continue;
        const opened = await openRequest({
          clientId: candidate.clientId,
          engagementId: candidate.engagementId,
          kind: 'upload_credit_report',
          disputeRound: decision.round,
          requestedById: null,
          now,
        });
        if (opened.result === 'opened') result.opened += 1;
      } catch (error) {
        logServerEvent({ level: 'error', event: 'client_requests.reimport.open_failed', resourceType: 'client', resourceId: candidate.clientId, error });
        result.failed += 1;
      }
    }
    seen += page.engagementsRead;
    if (page.engagementsRead < REMINDER_BATCH_SIZE || !page.lastEngagementId) return;
    afterId = page.lastEngagementId;
  }
}

/** Checked once per run: an active `request_reminder` template with a subject and an HTML body. */
async function reminderTemplateUsable(): Promise<boolean> {
  try {
    const template = await getTemplateByTrigger('request_reminder');
    if (template && template.subject?.trim() && template.htmlContent?.trim()) return true;
    logServerEvent({ level: 'warn', event: 'client_requests.reminders.no_template', error: 'no active request_reminder template; escalating instead of emailing' });
  } catch (error) {
    logServerEvent({ level: 'warn', event: 'client_requests.reminders.no_template', error });
  }
  return false;
}

async function processRequest(request: ReminderCandidate, now: Date): Promise<Outcome> {
  try {
    const decision = decideReminder({
      requestedAt: request.requestedAt,
      remindersSent: request.remindersSent,
      lastReminderAt: request.lastReminderAt,
      status: request.status,
      emailEnabled: request.emailEnabled,
      now,
    });
    if (decision.action === 'none') return 'none';
    if (await closeIfNoLongerNeeded(request, now)) return 'none';

    if (decision.action === 'escalate') {
      const escalated = await escalateRequest({
        requestId: request.id,
        clientId: request.clientId,
        assigneeId: request.assignedTo,
        title: escalationTaskTitle(request),
        now,
      });
      return escalated ? 'escalated' : 'none';
    }

    return await sendReminder(request, decision.reminderNumber, now);
  } catch (error) {
    logServerEvent({ level: 'error', event: 'client_requests.reminders.request_failed', resourceType: 'client_request', resourceId: request.id, error });
    return 'failed';
  }
}

/**
 * Claim first, then send. The claim (a conditional `reminders_sent` n - 1 to n) makes this run the only sender
 * of reminder n, so overlapping runs never email twice. If the email is not sent, the claim is released so the
 * next run retries. The email goes straight through the active template, with no automation rule needed, and
 * `sendAutomatedEmail` reports a delivered email as sent even when its send-log write fails, so a release only
 * follows a send that did not happen. The one gap left: if the process dies between the claim and the send, that
 * reminder is skipped (never doubled) and the schedule moves on to the next reminder and escalation.
 */
async function sendReminder(request: ReminderCandidate, reminderNumber: 1 | 2 | 3, now: Date): Promise<Outcome> {
  if (!(await claimReminder({ requestId: request.id, reminderNumber, now }))) return 'none';

  let sent = false;
  let sendError: unknown = null;
  try {
    const delivery = await sendAutomatedEmail(
      request.clientId,
      'request_reminder',
      { request_label: requestLabel(request), reminder_number: reminderNumber },
      { request_id: request.id, reminder_number: reminderNumber },
    );
    sent = delivery.success;
    if (!sent) sendError = delivery.error ?? 'reminder email was not sent';
  } catch (error) {
    sendError = error;
  }
  if (sent) return 'reminded';

  await releaseReminderClaim({ requestId: request.id, reminderNumber, previousLastReminderAt: request.lastReminderAt });
  logServerEvent({ level: 'error', event: 'client_requests.reminders.send_failed', resourceType: 'client_request', resourceId: request.id, error: sendError });
  return 'failed';
}

/**
 * Closes a request that no longer applies, so the client is never reminded (and staff never chased) for
 * something already done or withdrawn. Returns true when the request was closed or is no longer actionable.
 */
async function closeIfNoLongerNeeded(request: ReminderCandidate, now: Date): Promise<boolean> {
  switch (request.kind) {
    case 'sign_agreement': {
      if (await hasPendingAgreement(request.clientId, now)) return false;
      await cancelRequestById({ requestId: request.id, reason: 'agreement_no_longer_pending', now });
      logServerEvent({ level: 'info', event: 'client_requests.reminders.cancelled_no_pending_agreement', resourceType: 'client_request', resourceId: request.id });
      return true;
    }
    case 'upload_document': {
      if (!request.documentType) return false;
      const accepted = await listAcceptedDocumentTypes(request.clientId);
      if (!accepted.includes(request.documentType)) return false;
      await fulfilRequests({
        clientId: request.clientId,
        kind: 'upload_document',
        documentType: request.documentType,
        requestId: request.id,
        fulfilledByKind: 'system',
        now,
      });
      return true;
    }
    case 'upload_credit_report': {
      if (!(await hasCreditReportSince({ clientId: request.clientId, engagementId: request.serviceEngagementId, since: request.requestedAt }))) return false;
      await fulfilRequests({
        clientId: request.clientId,
        kind: 'upload_credit_report',
        requestId: request.id,
        fulfilledByKind: 'system',
        now,
      });
      return true;
    }
  }
}
