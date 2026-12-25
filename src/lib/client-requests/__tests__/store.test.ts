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

import {
  cancelRequest, cancelWaitingRequests, fulfilRequests, hasPendingAgreement, hasRequestForType, listReimportCandidates, loadRequestFacts, openRequest,
} from '@/lib/client-requests/store';
import { clientIdentityDocuments } from '@/db/schema';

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
    expect(where.sql).toContain('coalesce("client_requests"."document_type"::text, \'other\')');
    expect(where.sql).toContain('coalesce("client_requests"."dispute_round", 0)');
    expect(where.sql).toContain('"client_requests"."status" in');
    expect(where.params).toEqual(expect.arrayContaining(['c-1', 'sign_agreement', 'other', 0, 'open', 'escalated']));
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

  it('links the fulfilling document to the closed request, only when unlinked and of this client', async () => {
    const requestUpdate = queryChain([{ id: 'r-1' }]);
    const documentUpdate = queryChain([]);
    dbMock.update.mockReturnValueOnce(requestUpdate).mockReturnValueOnce(documentUpdate);
    await fulfilRequests({ clientId: 'c-1', kind: 'upload_document', documentType: 'government_id', documentId: 'doc-1', fulfilledByKind: 'client', now });
    expect(dbMock.update.mock.calls[1][0]).toBe(clientIdentityDocuments);
    expect(documentUpdate.set).toHaveBeenCalledWith({ clientRequestId: 'r-1' });
    const where = render(documentUpdate.where.mock.calls[0][0]);
    expect(where.sql).toContain('"client_identity_documents"."client_request_id" is null');
    expect(where.params).toEqual(['doc-1', 'c-1']);
  });

  it('does not touch the document when no request was closed', async () => {
    dbMock.update.mockReturnValueOnce(queryChain([]));
    await fulfilRequests({ clientId: 'c-1', kind: 'upload_document', documentType: 'other', documentId: 'doc-1', fulfilledByKind: 'staff', now });
    expect(dbMock.update).toHaveBeenCalledTimes(1);
  });
});

describe('cancelWaitingRequests', () => {
  it('cancels every waiting request of the kind with the reason', async () => {
    const update = queryChain([{ id: 'r-1' }]);
    dbMock.update.mockReturnValue(update);
    expect(await cancelWaitingRequests({ clientId: 'c-1', kind: 'sign_agreement', reason: 'superseded', now })).toBe(1);
    expect(update.set).toHaveBeenCalledWith({ status: 'cancelled', cancellationReason: 'superseded', updatedAt: now });
    expect(render(update.where.mock.calls[0][0]).params).toEqual(['c-1', 'sign_agreement', 'open', 'escalated']);
  });
});

describe('hasRequestForType / hasPendingAgreement', () => {
  it('counts waiting and fulfilled requests of the type, not cancelled ones', async () => {
    const select = queryChain([{ id: 'r-1' }]);
    dbMock.select.mockReturnValue(select);
    expect(await hasRequestForType('c-1', 'other')).toBe(true);
    expect(render(select.where.mock.calls[0][0]).params).toEqual(['c-1', 'upload_document', 'other', 'open', 'escalated', 'fulfilled']);
    dbMock.select.mockReturnValue(queryChain([]));
    expect(await hasRequestForType('c-1', 'other')).toBe(false);
  });

  it('looks for a pending agreement that has not expired', async () => {
    const select = queryChain([]);
    dbMock.select.mockReturnValue(select);
    expect(await hasPendingAgreement('c-1', now)).toBe(false);
    const where = render(select.where.mock.calls[0][0]);
    expect(where.sql).toContain('"client_agreements"."expires_at" is null');
    expect(where.sql).toContain('"client_agreements"."expires_at" >');
  });
});

describe('cancelRequest', () => {
  it('cancels a waiting request of this client and records who did it', async () => {
    const update = queryChain([{ id: 'r-1', kind: 'upload_document', documentType: 'government_id' }]);
    dbMock.update.mockReturnValue(update);
    expect(await cancelRequest({ clientId: 'c-1', requestId: 'r-1', actorUserId: 'staff-1', now })).toEqual({ result: 'cancelled' });
    expect(update.set).toHaveBeenCalledWith({ status: 'cancelled', cancellationReason: 'staff', updatedAt: now });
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
      .mockReturnValueOnce(queryChain([{ kind: 'upload_document', total: 2 }, { kind: 'sign_agreement', total: 1 }, { kind: 'upload_credit_report', total: 1 }]))
      .mockReturnValueOnce(queryChain([
        { id: 'd-1', documentType: 'government_id', reviewStatus: 'rejected', createdAt: new Date('2026-11-01T00:00:00Z') },
      ]));
    expect(await loadRequestFacts('c-1')).toEqual({ openRequests: 4, openDocumentRequests: 2, openReimportRequests: 1, rejectedDocuments: 1 });
  });
});

describe('listReimportCandidates and company letters', () => {
  const row = (round: number, escalationPath: string | null, day: string, policyDecision?: string | null) => ({
    engagementId: 'eng-1', round, escalationPath, policyDecision, firstSentAt: new Date(`2026-10-${day}T00:00:00Z`), total: 1, responses: 0,
  });
  const candidatesFor = async (...linked: unknown[]) => {
    const linkedChain = queryChain(linked);
    const unlinkedChain = queryChain([]);
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'eng-1', clientId: 'client-1' }]))
      .mockReturnValueOnce(linkedChain)
      .mockReturnValueOnce(unlinkedChain)
      .mockReturnValueOnce(queryChain([]));
    const { candidates } = await listReimportCandidates({ afterId: null, limit: 10 });
    return { candidates, linkedChain, unlinkedChain };
  };

  it('asks about the bureau round, not a company letter or CFPB complaint with a higher number', async () => {
    const { candidates, linkedChain, unlinkedChain } = await candidatesFor(
      row(2, 'bureau', '01'),
      row(3, 'collector', '15'),
      row(4, 'cfpb', '20'),
      row(5, null, '22', JSON.stringify({ targetRecipient: 'cfpb' })),
    );
    expect(candidates)
      .toEqual([expect.objectContaining({ round: 2, disputesInRound: 1, firstSentAt: new Date('2026-10-01T00:00:00Z') })]);
    const linkedFields = Object.keys(dbMock.select.mock.calls[1][0] ?? {});
    expect(linkedFields).toContain('policyDecision');
    expect(linkedChain.groupBy.mock.calls[0]).toHaveLength(6);
    expect(unlinkedChain.groupBy.mock.calls[0]).toHaveLength(6);
  });

  it('still asks after company letters or CFPB complaints when no bureau letter was sent', async () => {
    expect((await candidatesFor(row(2, 'creditor', '05'))).candidates).toEqual([expect.objectContaining({ round: 2 })]);
    expect((await candidatesFor(row(3, 'cfpb', '08'))).candidates).toEqual([expect.objectContaining({ round: 3 })]);
  });
});
