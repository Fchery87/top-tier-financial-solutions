import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({
  insert: vi.fn(),
  select: vi.fn(),
  update: vi.fn(),
  transaction: vi.fn(),
}));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: vi.fn() }));

import {
  cancelRequestById, claimReminder, escalateRequest, fulfilRequests, hasCreditReportSince, listOpenRequestsForReminders, listReimportCandidates, releaseReminderClaim,
} from '@/lib/client-requests/store';
import { clientRequests, tasks } from '@/db/schema';

const now = new Date('2026-12-01T12:00:00Z');
const dialect = new PgDialect();
const render = (condition: unknown) => dialect.sqlToQuery(condition as SQL);

beforeEach(() => {
  vi.resetAllMocks();
  dbMock.transaction.mockImplementation(async (work: (tx: typeof dbMock) => unknown) => work(dbMock));
});

const row = (id: string, clientId: string) => ({
  id, clientId, serviceEngagementId: null, kind: 'upload_document', documentType: 'government_id', disputeRound: null,
  status: 'open', requestedAt: now, remindersSent: 0, lastReminderAt: null, assignedTo: 'staff-1',
});

describe('listOpenRequestsForReminders', () => {
  it('pages open requests by id and marks clients whose email is off or unset in preferences', async () => {
    const requests = queryChain([row('r-1', 'c-1'), row('r-2', 'c-2')]);
    const prefs = queryChain([{ clientId: 'c-2' }]);
    dbMock.select.mockReturnValueOnce(requests).mockReturnValueOnce(prefs);

    const result = await listOpenRequestsForReminders({ afterId: 'r-0', limit: 50 });

    expect(result.map((r) => [r.id, r.emailEnabled])).toEqual([['r-1', true], ['r-2', false]]);
    const where = render(requests.where.mock.calls[0][0]);
    expect(where.sql).toContain('"client_requests"."status" =');
    expect(where.sql).toContain('"client_requests"."id" >');
    expect(where.params).toEqual(['open', 'r-0']);
    expect(requests.limit).toHaveBeenCalledWith(50);
    expect(requests.orderBy).toHaveBeenCalled();
    const prefsWhere = render(prefs.where.mock.calls[0][0]);
    expect(prefsWhere.sql).toContain('"client_notification_preferences"."email_enabled" = ');
    expect(prefsWhere.sql).toContain('"client_notification_preferences"."email_enabled" is null');
    expect(prefsWhere.params).toEqual(expect.arrayContaining(['c-1', 'c-2', false]));
  });

  it('never reads requests of archived clients (archived-client policy)', async () => {
    const requests = queryChain([]);
    dbMock.select.mockReturnValueOnce(requests);
    await listOpenRequestsForReminders({ afterId: null, limit: 50 });
    expect(render(requests.where.mock.calls[0][0]).sql).toContain('"clients"."archived_at" is null');
  });

  it('starts from the beginning without a cursor and skips the preference read for an empty page', async () => {
    const requests = queryChain([]);
    dbMock.select.mockReturnValueOnce(requests);
    expect(await listOpenRequestsForReminders({ afterId: null, limit: 50 })).toEqual([]);
    expect(render(requests.where.mock.calls[0][0]).params).toEqual(['open']);
    expect(dbMock.select).toHaveBeenCalledTimes(1);
  });
});

describe('claimReminder / releaseReminderClaim', () => {
  it('claims reminder n only while the request is open with n - 1 sent', async () => {
    const update = queryChain([{ id: 'r-1' }]);
    dbMock.update.mockReturnValue(update);
    expect(await claimReminder({ requestId: 'r-1', reminderNumber: 2, now })).toBe(true);
    expect(update.set).toHaveBeenCalledWith({ remindersSent: 2, lastReminderAt: now, updatedAt: now });
    const where = render(update.where.mock.calls[0][0]);
    expect(where.params).toEqual(['r-1', 'open', 1]);
    dbMock.update.mockReturnValue(queryChain([]));
    expect(await claimReminder({ requestId: 'r-1', reminderNumber: 2, now })).toBe(false);
  });

  it('releases only its own claim', async () => {
    const update = queryChain([{ id: 'r-1' }]);
    dbMock.update.mockReturnValue(update);
    const previous = new Date('2026-11-28T12:00:00Z');
    expect(await releaseReminderClaim({ requestId: 'r-1', reminderNumber: 2, previousLastReminderAt: previous })).toBe(true);
    expect(update.set).toHaveBeenCalledWith({ remindersSent: 1, lastReminderAt: previous });
    expect(render(update.where.mock.calls[0][0]).params).toEqual(['r-1', 2]);
  });
});

describe('escalateRequest', () => {
  it('creates a private high-priority task due now and marks the request escalated, in one transaction', async () => {
    const insert = queryChain([]);
    const update = queryChain([{ id: 'r-1' }]);
    dbMock.insert.mockReturnValue(insert);
    dbMock.update.mockReturnValue(update);

    expect(await escalateRequest({ requestId: 'r-1', clientId: 'c-1', assigneeId: 'staff-1', title: 'Follow up', now })).toBe(true);
    expect(dbMock.transaction).toHaveBeenCalled();
    expect(dbMock.insert).toHaveBeenCalledWith(tasks);
    const task = insert.values.mock.calls[0][0];
    expect(task).toEqual(expect.objectContaining({
      clientId: 'c-1', assigneeId: 'staff-1', title: 'Follow up', priority: 'high', dueDate: now, visibleToClient: false, status: 'todo',
    }));
    expect(dbMock.update).toHaveBeenCalledWith(clientRequests);
    expect(update.set).toHaveBeenCalledWith({ status: 'escalated', escalatedAt: now, escalationTaskId: task.id, updatedAt: now });
    expect(render(update.where.mock.calls[0][0]).params).toEqual(['r-1', 'open']);
  });

  it('rolls the task back and reports false when the request is no longer open', async () => {
    dbMock.insert.mockReturnValue(queryChain([]));
    dbMock.update.mockReturnValue(queryChain([]));
    let rolledBack = false;
    dbMock.transaction.mockImplementation(async (work: (tx: typeof dbMock) => unknown) => {
      try { return await work(dbMock); } catch (error) { rolledBack = true; throw error; }
    });
    expect(await escalateRequest({ requestId: 'r-1', clientId: 'c-1', assigneeId: null, title: 'Follow up', now })).toBe(false);
    expect(rolledBack).toBe(true);
  });
});

describe('cancelRequestById', () => {
  it('cancels one waiting request with the reason', async () => {
    const update = queryChain([{ id: 'r-1' }]);
    dbMock.update.mockReturnValue(update);
    expect(await cancelRequestById({ requestId: 'r-1', reason: 'agreement_no_longer_pending', now })).toBe(true);
    expect(update.set).toHaveBeenCalledWith({ status: 'cancelled', cancellationReason: 'agreement_no_longer_pending', updatedAt: now });
    expect(render(update.where.mock.calls[0][0]).params).toEqual(['r-1', 'open', 'escalated']);
  });
});

describe('fulfilRequests by id', () => {
  it('narrows to one request when given its id', async () => {
    const update = queryChain([{ id: 'r-1' }]);
    dbMock.update.mockReturnValue(update);
    await fulfilRequests({ clientId: 'c-1', kind: 'upload_document', documentType: 'government_id', requestId: 'r-1', fulfilledByKind: 'system', now });
    const where = render(update.where.mock.calls[0][0]);
    expect(where.sql).toContain('"client_requests"."id" =');
    expect(where.params).toContain('r-1');
  });
});

describe('hasCreditReportSince', () => {
  it('looks for a completed report imported after the request, on its engagement or none', async () => {
    const select = queryChain([{ id: 'cr-1' }]);
    dbMock.select.mockReturnValue(select);
    expect(await hasCreditReportSince({ clientId: 'c-1', engagementId: 'e-1', since: now })).toBe(true);
    const where = render(select.where.mock.calls[0][0]);
    expect(where.sql).toContain('"credit_reports"."parse_status" =');
    expect(where.sql).toContain('"credit_reports"."created_at" >');
    expect(where.sql).toContain('"credit_reports"."service_engagement_id" is null');
    expect(where.params).toEqual(expect.arrayContaining(['c-1', 'completed', 'e-1']));
  });

  it('only counts reports without an engagement when the request has none', async () => {
    const select = queryChain([]);
    dbMock.select.mockReturnValue(select);
    expect(await hasCreditReportSince({ clientId: 'c-1', engagementId: null, since: now })).toBe(false);
    const where = render(select.where.mock.calls[0][0]);
    expect(where.sql).toContain('"credit_reports"."service_engagement_id" is null');
    expect(where.params).not.toContain(null);
  });
});

describe('listReimportCandidates', () => {
  it('picks the highest sent round per active engagement and flags rounds already asked for', async () => {
    const engagements = queryChain([{ id: 'e-1', clientId: 'c-1' }, { id: 'e-2', clientId: 'c-2' }, { id: 'e-3', clientId: 'c-3' }]);
    const rounds = queryChain([
      { engagementId: 'e-1', round: 1, firstSentAt: new Date('2026-10-01T00:00:00Z'), total: 3, responses: 3 },
      { engagementId: 'e-1', round: 2, firstSentAt: new Date('2026-11-01T00:00:00Z'), total: 4, responses: 1 },
      { engagementId: 'e-2', round: 1, firstSentAt: new Date('2026-11-05T00:00:00Z'), total: 2, responses: 0 },
    ]);
    const asked = queryChain([{ clientId: 'c-1', disputeRound: 1 }, { clientId: 'c-2', disputeRound: 1 }]);
    dbMock.select.mockReturnValueOnce(engagements).mockReturnValueOnce(rounds).mockReturnValueOnce(queryChain([])).mockReturnValueOnce(asked);

    const result = await listReimportCandidates({ afterId: 'e-0', limit: 50 });

    expect(result.engagementsRead).toBe(3);
    expect(result.lastEngagementId).toBe('e-3');
    expect(result.candidates).toEqual([
      { engagementId: 'e-1', clientId: 'c-1', round: 2, firstSentAt: new Date('2026-11-01T00:00:00Z'), disputesInRound: 4, responsesInRound: 1, hasRequestForRound: false },
      { engagementId: 'e-2', clientId: 'c-2', round: 1, firstSentAt: new Date('2026-11-05T00:00:00Z'), disputesInRound: 2, responsesInRound: 0, hasRequestForRound: true },
    ]);
  });

  it('limits to active credit restoration engagements and only sent, non-withdrawn disputes', async () => {
    const engagements = queryChain([{ id: 'e-1', clientId: 'c-1' }]);
    const rounds = queryChain([]);
    dbMock.select.mockReturnValueOnce(engagements).mockReturnValueOnce(rounds).mockReturnValueOnce(queryChain([]));
    await listReimportCandidates({ afterId: null, limit: 10 });

    const engagementWhere = render(engagements.where.mock.calls[0][0]);
    expect(engagementWhere.params).toEqual(expect.arrayContaining(['active', 'credit_restoration']));
    expect(engagementWhere.sql).toContain('"clients"."archived_at" is null');
    const disputeWhere = render(rounds.where.mock.calls[0][0]);
    expect(disputeWhere.sql).toContain('"disputes"."sent_at" is not null');
    expect(disputeWhere.sql).toContain('not in');
    expect(disputeWhere.params).toEqual(expect.arrayContaining(['draft', 'ready', 'withdrawn', 'cancelled']));
  });

  it('returns nothing and reads no disputes when there are no engagements', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    expect(await listReimportCandidates({ afterId: null, limit: 10 })).toEqual({ candidates: [], engagementsRead: 0, lastEngagementId: null, ambiguousClientIds: [] });
    expect(dbMock.select).toHaveBeenCalledTimes(1);
  });
});

describe('listReimportCandidates legacy disputes without an engagement', () => {
  const at = (iso: string) => new Date(iso);

  it("attributes them to the client's single active engagement and merges with linked disputes of the round", async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'e-1', clientId: 'c-1' }]))
      .mockReturnValueOnce(queryChain([{ engagementId: 'e-1', round: 2, firstSentAt: at('2026-11-10T00:00:00Z'), total: 1, responses: 0 }]))
      .mockReturnValueOnce(queryChain([
        { clientId: 'c-1', round: 2, firstSentAt: at('2026-11-02T00:00:00Z'), total: 2, responses: 2 },
        { clientId: 'c-1', round: 3, firstSentAt: at('2026-12-01T00:00:00Z'), total: 1, responses: 0 },
      ]))
      .mockReturnValueOnce(queryChain([{ clientId: 'c-1', total: 1 }]))
      .mockReturnValueOnce(queryChain([]));

    const result = await listReimportCandidates({ afterId: null, limit: 10 });

    expect(result.ambiguousClientIds).toEqual([]);
    expect(result.candidates).toEqual([
      { engagementId: 'e-1', clientId: 'c-1', round: 3, firstSentAt: at('2026-12-01T00:00:00Z'), disputesInRound: 1, responsesInRound: 0, hasRequestForRound: false },
    ]);
  });

  it('merges a legacy round into the linked round when it is the latest', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'e-1', clientId: 'c-1' }]))
      .mockReturnValueOnce(queryChain([{ engagementId: 'e-1', round: 2, firstSentAt: at('2026-11-10T00:00:00Z'), total: 1, responses: 0 }]))
      .mockReturnValueOnce(queryChain([{ clientId: 'c-1', round: 2, firstSentAt: at('2026-11-02T00:00:00Z'), total: 2, responses: 2 }]))
      .mockReturnValueOnce(queryChain([{ clientId: 'c-1', total: 1 }]))
      .mockReturnValueOnce(queryChain([]));
    const result = await listReimportCandidates({ afterId: null, limit: 10 });
    expect(result.candidates[0]).toMatchObject({ round: 2, firstSentAt: at('2026-11-02T00:00:00Z'), disputesInRound: 3, responsesInRound: 2 });
  });

  it('ignores them and reports the client when it has several active engagements', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'e-1', clientId: 'c-1' }, { id: 'e-2', clientId: 'c-1' }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([{ clientId: 'c-1', round: 1, firstSentAt: at('2026-11-02T00:00:00Z'), total: 2, responses: 2 }]))
      .mockReturnValueOnce(queryChain([{ clientId: 'c-1', total: 2 }]));

    const result = await listReimportCandidates({ afterId: null, limit: 10 });

    expect(result.candidates).toEqual([]);
    expect(result.ambiguousClientIds).toEqual(['c-1']);
  });
});
