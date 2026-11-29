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
const activityMock = vi.hoisted(() => ({ recordAdminActivity: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-activity', () => activityMock);

import { cancelRequest, fulfilRequests, loadRequestFacts, openRequest } from '@/lib/client-requests/store';

const now = new Date('2026-12-01T12:00:00Z');
const dialect = new PgDialect();
const render = (condition: unknown) => dialect.sqlToQuery(condition as SQL);

beforeEach(() => {
  vi.resetAllMocks();
  dbMock.transaction.mockImplementation(async (work: (tx: typeof dbMock) => unknown) => work(dbMock));
});

describe('openRequest', () => {
  it('inserts with onConflictDoNothing and reports opened', async () => {
    const insert = queryChain([{ id: 'r-new' }]);
    dbMock.insert.mockReturnValue(insert);
    const result = await openRequest({ clientId: 'c-1', engagementId: 'e-1', kind: 'upload_document', documentType: 'government_id', requestedById: 'staff-1', now });
    expect(result).toEqual({ result: 'opened', id: 'r-new' });
    expect(insert.onConflictDoNothing).toHaveBeenCalled();
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'c-1', serviceEngagementId: 'e-1', kind: 'upload_document', documentType: 'government_id',
      disputeRound: null, status: 'open', requestedAt: now, requestedById: 'staff-1',
    }));
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('returns the waiting request when the unique index blocks the insert', async () => {
    dbMock.insert.mockReturnValue(queryChain([]));
    const select = queryChain([{ id: 'r-old' }]);
    dbMock.select.mockReturnValue(select);
    const result = await openRequest({ clientId: 'c-1', engagementId: null, kind: 'sign_agreement', requestedById: null, now });
    expect(result).toEqual({ result: 'exists', id: 'r-old' });
    const where = render(select.where.mock.calls[0][0]);
    expect(where.sql).toContain('coalesce("client_requests"."document_type"::text, \'\')');
    expect(where.sql).toContain('coalesce("client_requests"."dispute_round", 0)');
    expect(where.sql).toContain('"client_requests"."status" in');
    expect(where.params).toEqual(expect.arrayContaining(['c-1', 'sign_agreement', '', 0, 'open', 'escalated']));
  });

  it('retries the insert once when the blocking request closed before it was read', async () => {
    dbMock.insert.mockReturnValueOnce(queryChain([])).mockReturnValueOnce(queryChain([{ id: 'r-2' }]));
    dbMock.select.mockReturnValue(queryChain([]));
    const result = await openRequest({ clientId: 'c-1', engagementId: null, kind: 'sign_agreement', requestedById: null, now });
    expect(result).toEqual({ result: 'opened', id: 'r-2' });
  });
});

describe('fulfilRequests', () => {
  it('closes only waiting requests that match, with a conditional update', async () => {
    const update = queryChain([{ id: 'r-1' }, { id: 'r-2' }]);
    dbMock.update.mockReturnValue(update);
    const closed = await fulfilRequests({ clientId: 'c-1', kind: 'upload_document', documentType: 'proof_of_address', fulfilledByKind: 'client', now });
    expect(closed).toBe(2);
    expect(update.set).toHaveBeenCalledWith({ status: 'fulfilled', fulfilledAt: now, fulfilledByKind: 'client', updatedAt: now });
    const where = render(update.where.mock.calls[0][0]);
    expect(where.sql).toContain('"client_requests"."status" in');
    expect(where.sql).toContain('"client_requests"."document_type" =');
    expect(where.params).toEqual(expect.arrayContaining(['c-1', 'upload_document', 'proof_of_address', 'open', 'escalated']));
  });

  it('filters by engagement and request time when asked', async () => {
    const update = queryChain([]);
    dbMock.update.mockReturnValue(update);
    await fulfilRequests({ clientId: 'c-1', kind: 'upload_credit_report', engagementId: 'e-1', requestedBefore: now, fulfilledByKind: 'system', now });
    const where = render(update.where.mock.calls[0][0]);
    expect(where.sql).toContain('"client_requests"."service_engagement_id" =');
    expect(where.sql).toContain('"client_requests"."requested_at" <');
    expect(where.sql).not.toContain('document_type');
  });
});

describe('cancelRequest', () => {
  it('cancels a waiting request of this client and records who did it', async () => {
    const update = queryChain([{ id: 'r-1', kind: 'upload_document', documentType: 'government_id' }]);
    dbMock.update.mockReturnValue(update);
    expect(await cancelRequest({ clientId: 'c-1', requestId: 'r-1', actorUserId: 'staff-1', now })).toEqual({ result: 'cancelled' });
    const where = render(update.where.mock.calls[0][0]);
    expect(where.params).toEqual(expect.arrayContaining(['r-1', 'c-1', 'open', 'escalated']));
    expect(activityMock.recordAdminActivity).toHaveBeenCalledWith(dbMock, expect.objectContaining({ actorUserId: 'staff-1', action: 'client_request.cancelled', subjectId: 'c-1' }));
  });

  it('reports not_found for a request of another client', async () => {
    dbMock.update.mockReturnValue(queryChain([]));
    const select = queryChain([]);
    dbMock.select.mockReturnValue(select);
    expect(await cancelRequest({ clientId: 'c-1', requestId: 'r-9', actorUserId: 'staff-1', now })).toEqual({ result: 'not_found' });
    expect(render(select.where.mock.calls[0][0]).params).toEqual(['r-9', 'c-1']);
    expect(activityMock.recordAdminActivity).not.toHaveBeenCalled();
  });

  it('reports not_waiting for an already closed request', async () => {
    dbMock.update.mockReturnValue(queryChain([]));
    dbMock.select.mockReturnValue(queryChain([{ status: 'fulfilled' }]));
    expect(await cancelRequest({ clientId: 'c-1', requestId: 'r-1', actorUserId: 'staff-1', now })).toEqual({ result: 'not_waiting', status: 'fulfilled' });
  });
});

describe('loadRequestFacts', () => {
  it('counts waiting requests and unresolved rejections', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ kind: 'upload_document', total: 2 }, { kind: 'sign_agreement', total: 1 }]))
      .mockReturnValueOnce(queryChain([
        { documentType: 'government_id', reviewStatus: 'rejected', createdAt: new Date('2026-11-01T00:00:00Z') },
      ]));
    expect(await loadRequestFacts('c-1')).toEqual({ openRequests: 3, openDocumentRequests: 2, rejectedDocuments: 1 });
  });
});
