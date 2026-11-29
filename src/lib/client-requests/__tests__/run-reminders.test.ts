import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  listOpenRequestsForReminders: vi.fn(),
  claimReminder: vi.fn(),
  releaseReminderClaim: vi.fn(),
  escalateRequest: vi.fn(),
  cancelRequestById: vi.fn(),
  fulfilRequests: vi.fn(),
  hasPendingAgreement: vi.fn(),
  listAcceptedDocumentTypes: vi.fn(),
  hasCreditReportSince: vi.fn(),
}));
const email = vi.hoisted(() => ({ triggerAutomation: vi.fn() }));
const logger = vi.hoisted(() => ({ logServerEvent: vi.fn() }));
vi.mock('@/lib/client-requests/store', () => store);
vi.mock('@/lib/email-service', () => email);
vi.mock('@/lib/server-logger', () => logger);

import { REMINDER_BATCH_SIZE, runClientReminders } from '@/lib/client-requests/run-reminders';

const DAY = 24 * 3600_000;
const now = new Date('2026-12-20T14:00:00Z');
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY);

type Candidate = {
  id: string;
  clientId: string;
  serviceEngagementId: string | null;
  kind: 'sign_agreement' | 'upload_document' | 'upload_credit_report';
  documentType: string | null;
  disputeRound: number | null;
  status: 'open';
  requestedAt: Date;
  remindersSent: number;
  lastReminderAt: Date | null;
  assignedTo: string | null;
  emailEnabled: boolean;
};

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    id: 'req-1',
    clientId: 'client-1',
    serviceEngagementId: 'eng-1',
    kind: 'upload_document',
    documentType: 'government_id',
    disputeRound: null,
    status: 'open',
    requestedAt: daysAgo(2),
    remindersSent: 0,
    lastReminderAt: null,
    assignedTo: 'staff-1',
    emailEnabled: true,
    ...overrides,
  };
}

function batches(...pages: Candidate[][]) {
  for (const page of pages) store.listOpenRequestsForReminders.mockResolvedValueOnce(page);
  store.listOpenRequestsForReminders.mockResolvedValue([]);
}

beforeEach(() => {
  vi.resetAllMocks();
  store.claimReminder.mockResolvedValue(true);
  store.releaseReminderClaim.mockResolvedValue(true);
  store.escalateRequest.mockResolvedValue(true);
  store.cancelRequestById.mockResolvedValue(true);
  store.fulfilRequests.mockResolvedValue(1);
  store.hasPendingAgreement.mockResolvedValue(true);
  store.listAcceptedDocumentTypes.mockResolvedValue([]);
  store.hasCreditReportSince.mockResolvedValue(false);
  email.triggerAutomation.mockResolvedValue({ rules: 1, sent: 1, failed: 0 });
});

describe('runClientReminders', () => {
  it('claims the reminder, then emails the client with only the request label and ids', async () => {
    batches([candidate()]);
    const result = await runClientReminders(now);

    expect(result).toEqual({ reminded: 1, escalated: 0, opened: 0, failed: 0 });
    expect(store.claimReminder).toHaveBeenCalledWith({ requestId: 'req-1', reminderNumber: 1, now });
    expect(email.triggerAutomation).toHaveBeenCalledWith(
      'request_reminder',
      'client-1',
      { request_label: 'upload your government ID', reminder_number: 1 },
      { request_id: 'req-1', reminder_number: 1 },
    );
    expect(store.claimReminder.mock.invocationCallOrder[0]).toBeLessThan(email.triggerAutomation.mock.invocationCallOrder[0]);
    expect(store.releaseReminderClaim).not.toHaveBeenCalled();
  });

  it('does not email when another run already claimed the reminder', async () => {
    batches([candidate()]);
    store.claimReminder.mockResolvedValue(false);
    const result = await runClientReminders(now);

    expect(result).toEqual({ reminded: 0, escalated: 0, opened: 0, failed: 0 });
    expect(email.triggerAutomation).not.toHaveBeenCalled();
  });

  it('releases the claim and counts a failure when the email was not sent', async () => {
    batches([candidate({ remindersSent: 1, lastReminderAt: daysAgo(3), requestedAt: daysAgo(5) })]);
    email.triggerAutomation.mockResolvedValue({ rules: 1, sent: 0, failed: 1 });
    const result = await runClientReminders(now);

    expect(result).toEqual({ reminded: 0, escalated: 0, opened: 0, failed: 1 });
    expect(store.releaseReminderClaim).toHaveBeenCalledWith({ requestId: 'req-1', reminderNumber: 2, previousLastReminderAt: daysAgo(3) });
  });

  it('releases the claim and counts a failure when no automation rule sent anything', async () => {
    batches([candidate()]);
    email.triggerAutomation.mockResolvedValue({ rules: 0, sent: 0, failed: 0 });
    const result = await runClientReminders(now);

    expect(result.failed).toBe(1);
    expect(result.reminded).toBe(0);
    expect(store.releaseReminderClaim).toHaveBeenCalledWith({ requestId: 'req-1', reminderNumber: 1, previousLastReminderAt: null });
  });

  it('releases the claim when sending throws, and keeps going with the next request', async () => {
    batches([candidate({ id: 'req-1' }), candidate({ id: 'req-2', clientId: 'client-2' })]);
    email.triggerAutomation.mockRejectedValueOnce(new Error('provider down'));
    const result = await runClientReminders(now);

    expect(result).toEqual({ reminded: 1, escalated: 0, opened: 0, failed: 1 });
    expect(store.releaseReminderClaim).toHaveBeenCalledTimes(1);
    expect(store.releaseReminderClaim).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'req-1' }));
    expect(logger.logServerEvent).toHaveBeenCalledWith(expect.objectContaining({ level: 'error', resourceId: 'req-1' }));
  });

  it('counts a sent email as reminded even when one of several rules failed', async () => {
    batches([candidate()]);
    email.triggerAutomation.mockResolvedValue({ rules: 2, sent: 1, failed: 1 });
    const result = await runClientReminders(now);

    expect(result.reminded).toBe(1);
    expect(store.releaseReminderClaim).not.toHaveBeenCalled();
  });

  it('never emails a client with email turned off, and escalates on day 2 instead', async () => {
    batches([candidate({ emailEnabled: false })]);
    const result = await runClientReminders(now);

    expect(result).toEqual({ reminded: 0, escalated: 1, opened: 0, failed: 0 });
    expect(email.triggerAutomation).not.toHaveBeenCalled();
    expect(store.claimReminder).not.toHaveBeenCalled();
    expect(store.escalateRequest).toHaveBeenCalledWith({
      requestId: 'req-1',
      clientId: 'client-1',
      assigneeId: 'staff-1',
      title: 'Follow up: client has not uploaded government ID',
      now,
    });
  });

  it('escalates three days after the third reminder', async () => {
    batches([candidate({ kind: 'upload_credit_report', documentType: null, disputeRound: 2, requestedAt: daysAgo(13), remindersSent: 3, lastReminderAt: daysAgo(3), assignedTo: null })]);
    const result = await runClientReminders(now);

    expect(result.escalated).toBe(1);
    expect(store.escalateRequest).toHaveBeenCalledWith(expect.objectContaining({ assigneeId: null, title: "Pull this client's credit report (round 2)" }));
  });

  it('does not count an escalation another run already made', async () => {
    batches([candidate({ emailEnabled: false })]);
    store.escalateRequest.mockResolvedValue(false);
    const result = await runClientReminders(now);

    expect(result).toEqual({ reminded: 0, escalated: 0, opened: 0, failed: 0 });
  });

  it('does nothing for a request that is not due yet', async () => {
    batches([candidate({ requestedAt: daysAgo(1) })]);
    const result = await runClientReminders(now);

    expect(result).toEqual({ reminded: 0, escalated: 0, opened: 0, failed: 0 });
    expect(store.claimReminder).not.toHaveBeenCalled();
    expect(store.escalateRequest).not.toHaveBeenCalled();
  });

  it('cancels a signature request whose agreement is no longer pending instead of emailing', async () => {
    batches([candidate({ kind: 'sign_agreement', documentType: null })]);
    store.hasPendingAgreement.mockResolvedValue(false);
    const result = await runClientReminders(now);

    expect(store.hasPendingAgreement).toHaveBeenCalledWith('client-1', now);
    expect(store.cancelRequestById).toHaveBeenCalledWith({ requestId: 'req-1', reason: 'agreement_no_longer_pending', now });
    expect(email.triggerAutomation).not.toHaveBeenCalled();
    expect(store.claimReminder).not.toHaveBeenCalled();
    expect(result).toEqual({ reminded: 0, escalated: 0, opened: 0, failed: 0 });
  });

  it('reminds about a signature while the agreement is still pending', async () => {
    batches([candidate({ kind: 'sign_agreement', documentType: null })]);
    const result = await runClientReminders(now);

    expect(result.reminded).toBe(1);
    expect(email.triggerAutomation).toHaveBeenCalledWith('request_reminder', 'client-1', expect.objectContaining({ request_label: 'sign your service agreement' }), expect.anything());
  });

  it('does not escalate a signature request whose agreement is no longer pending', async () => {
    batches([candidate({ kind: 'sign_agreement', documentType: null, emailEnabled: false })]);
    store.hasPendingAgreement.mockResolvedValue(false);
    await runClientReminders(now);

    expect(store.escalateRequest).not.toHaveBeenCalled();
    expect(store.cancelRequestById).toHaveBeenCalled();
  });

  it('fulfils a document request already met by an accepted document instead of emailing', async () => {
    batches([candidate()]);
    store.listAcceptedDocumentTypes.mockResolvedValue(['government_id']);
    const result = await runClientReminders(now);

    expect(store.fulfilRequests).toHaveBeenCalledWith({
      clientId: 'client-1', kind: 'upload_document', documentType: 'government_id', requestId: 'req-1', fulfilledByKind: 'system', now,
    });
    expect(email.triggerAutomation).not.toHaveBeenCalled();
    expect(result).toEqual({ reminded: 0, escalated: 0, opened: 0, failed: 0 });
  });

  it('fulfils a credit report request when a report was imported after it opened', async () => {
    const requestedAt = daysAgo(5);
    batches([candidate({ kind: 'upload_credit_report', documentType: null, disputeRound: 1, requestedAt, remindersSent: 1 })]);
    store.hasCreditReportSince.mockResolvedValue(true);
    await runClientReminders(now);

    expect(store.hasCreditReportSince).toHaveBeenCalledWith({ clientId: 'client-1', engagementId: 'eng-1', since: requestedAt });
    expect(store.fulfilRequests).toHaveBeenCalledWith(expect.objectContaining({ kind: 'upload_credit_report', requestId: 'req-1', fulfilledByKind: 'system' }));
    expect(email.triggerAutomation).not.toHaveBeenCalled();
  });

  it('does not check whether a request still applies when nothing is due', async () => {
    batches([candidate({ kind: 'sign_agreement', documentType: null, requestedAt: daysAgo(1) })]);
    await runClientReminders(now);
    expect(store.hasPendingAgreement).not.toHaveBeenCalled();
  });

  it('counts a request whose check throws as failed and keeps going', async () => {
    batches([candidate({ id: 'req-1', kind: 'sign_agreement', documentType: null }), candidate({ id: 'req-2' })]);
    store.hasPendingAgreement.mockRejectedValue(new Error('db blip'));
    const result = await runClientReminders(now);

    expect(result).toEqual({ reminded: 1, escalated: 0, opened: 0, failed: 1 });
  });

  it('pages through open requests in bounded batches by id', async () => {
    const full = Array.from({ length: REMINDER_BATCH_SIZE }, (_, index) => candidate({ id: `req-${String(index).padStart(4, '0')}`, requestedAt: daysAgo(1) }));
    batches(full, [candidate({ id: 'req-zzzz' })]);
    const result = await runClientReminders(now);

    expect(store.listOpenRequestsForReminders).toHaveBeenNthCalledWith(1, { afterId: null, limit: REMINDER_BATCH_SIZE });
    expect(store.listOpenRequestsForReminders).toHaveBeenNthCalledWith(2, { afterId: full[full.length - 1].id, limit: REMINDER_BATCH_SIZE });
    expect(store.listOpenRequestsForReminders).toHaveBeenCalledTimes(2);
    expect(result.reminded).toBe(1);
  });

  it('lets a failure to load requests propagate so the route can return 500', async () => {
    store.listOpenRequestsForReminders.mockRejectedValue(new Error('no connection'));
    await expect(runClientReminders(now)).rejects.toThrow('no connection');
  });
});
