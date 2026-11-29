import { describe, expect, it } from 'vitest';
import {
  ESCALATE_AFTER_LAST_REMINDER_DAYS, REMINDER_DAYS, decideReminder, escalationTaskTitle, requestLabel,
} from '@/lib/client-requests/rules';

const requestedAt = new Date('2026-12-01T09:00:00Z');
const at = (days: number, hours = 0) => new Date(requestedAt.getTime() + (days * 24 + hours) * 3600_000);
const base = { requestedAt, remindersSent: 0, lastReminderAt: null, status: 'open' as const, emailEnabled: true };

describe('decideReminder', () => {
  it('uses the agreed schedule', () => {
    expect(REMINDER_DAYS).toEqual([2, 5, 10]);
    expect(ESCALATE_AFTER_LAST_REMINDER_DAYS).toBe(3);
  });

  it('waits until day 2', () => {
    expect(decideReminder({ ...base, now: at(1, 23) })).toEqual({ action: 'none' });
    expect(decideReminder({ ...base, now: at(2) })).toEqual({ action: 'send_reminder', reminderNumber: 1 });
  });

  it('sends reminder 2 on day 5 and 3 on day 10', () => {
    expect(decideReminder({ ...base, remindersSent: 1, now: at(4, 23) })).toEqual({ action: 'none' });
    expect(decideReminder({ ...base, remindersSent: 1, now: at(5) })).toEqual({ action: 'send_reminder', reminderNumber: 2 });
    expect(decideReminder({ ...base, remindersSent: 2, now: at(9, 23) })).toEqual({ action: 'none' });
    expect(decideReminder({ ...base, remindersSent: 2, now: at(10) })).toEqual({ action: 'send_reminder', reminderNumber: 3 });
  });

  it('sends only the next reminder after a missed run, never two', () => {
    expect(decideReminder({ ...base, remindersSent: 0, now: at(11) })).toEqual({ action: 'send_reminder', reminderNumber: 1 });
  });

  it('escalates three days after the third reminder', () => {
    const lastReminderAt = at(10);
    expect(decideReminder({ ...base, remindersSent: 3, lastReminderAt, now: at(12, 23) })).toEqual({ action: 'none' });
    expect(decideReminder({ ...base, remindersSent: 3, lastReminderAt, now: at(13) })).toEqual({ action: 'escalate' });
  });

  it('escalates on day 13 whatever was sent, so failing reminders never stall a request', () => {
    expect(decideReminder({ ...base, remindersSent: 0, now: at(12, 23) })).toEqual({ action: 'send_reminder', reminderNumber: 1 });
    expect(decideReminder({ ...base, remindersSent: 0, now: at(13) })).toEqual({ action: 'escalate' });
    expect(decideReminder({ ...base, remindersSent: 1, lastReminderAt: at(12), now: at(13) })).toEqual({ action: 'escalate' });
  });

  it('escalates by day 13 even when the third reminder went out late', () => {
    expect(decideReminder({ ...base, remindersSent: 3, lastReminderAt: at(12), now: at(13) })).toEqual({ action: 'escalate' });
  });

  it('escalates on day 2 when the client turned email off', () => {
    expect(decideReminder({ ...base, emailEnabled: false, now: at(1) })).toEqual({ action: 'none' });
    expect(decideReminder({ ...base, emailEnabled: false, now: at(2) })).toEqual({ action: 'escalate' });
  });

  it('does nothing for escalated, fulfilled or cancelled requests', () => {
    for (const status of ['escalated', 'fulfilled', 'cancelled'] as const) {
      expect(decideReminder({ ...base, status, now: at(30) })).toEqual({ action: 'none' });
      expect(decideReminder({ ...base, status, emailEnabled: false, now: at(30) })).toEqual({ action: 'none' });
    }
  });
});

describe('escalationTaskTitle', () => {
  it('names the missing signature', () => {
    expect(escalationTaskTitle({ kind: 'sign_agreement', documentType: null, disputeRound: null }))
      .toBe('Follow up: client has not signed the agreement');
  });

  it('names the missing document type', () => {
    expect(escalationTaskTitle({ kind: 'upload_document', documentType: 'proof_of_address', disputeRound: null }))
      .toBe('Follow up: client has not uploaded proof of address');
    expect(escalationTaskTitle({ kind: 'upload_document', documentType: null, disputeRound: null }))
      .toBe('Follow up: client has not uploaded document');
  });

  it('asks staff to pull the credit report, with the round when known', () => {
    expect(escalationTaskTitle({ kind: 'upload_credit_report', documentType: null, disputeRound: 2 }))
      .toBe("Pull this client's credit report (round 2)");
    expect(escalationTaskTitle({ kind: 'upload_credit_report', documentType: null, disputeRound: null }))
      .toBe("Pull this client's credit report");
  });
});

describe('requestLabel', () => {
  it('describes what the client is asked for, without any personal data', () => {
    expect(requestLabel({ kind: 'sign_agreement', documentType: null })).toBe('sign your service agreement');
    expect(requestLabel({ kind: 'upload_document', documentType: 'government_id' })).toBe('upload your government ID');
    expect(requestLabel({ kind: 'upload_document', documentType: null })).toBe('upload your document');
    expect(requestLabel({ kind: 'upload_credit_report', documentType: null })).toBe('upload an updated credit report');
  });
});
