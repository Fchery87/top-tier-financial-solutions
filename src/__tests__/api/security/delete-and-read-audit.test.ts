// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const recordAdminActivityMock = vi.hoisted(() => vi.fn());
const recordSensitiveReadMock = vi.hoisted(() => vi.fn());
const deleteFromR2Mock = vi.hoisted(() => vi.fn());
const state = vi.hoisted(() => ({ selectRows: [] as unknown[], deletedRows: [{ id: 'x' }] as unknown[] }));
const txMock = vi.hoisted(() => ({ delete: vi.fn(), insert: vi.fn(), select: vi.fn(), update: vi.fn() }));
const dbMock = vi.hoisted(() => ({ select: vi.fn(), delete: vi.fn(), transaction: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: recordAdminActivityMock }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: recordSensitiveReadMock }));
vi.mock('@/lib/r2-storage', () => ({ deleteFromR2: deleteFromR2Mock, uploadToR2: vi.fn(), getSignedDownloadUrl: vi.fn() }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
vi.mock('@/lib/next-round-store', () => ({ moveCycleToSentIfComplete: vi.fn(), loadDisputeCycle: vi.fn(), moveCycleToReady: vi.fn() }));
vi.mock('@/lib/client-display-identity', () => ({ decryptClientName: () => ({ fullName: 'Pat Doe' }) }));

const staff = { id: 'staff-1', email: 's@example.com', role: 'super_admin' };
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const del = (path: string) => new NextRequest(`http://localhost${path}`, { method: 'DELETE' });

beforeEach(() => {
  vi.clearAllMocks();
  requireCapabilityMock.mockResolvedValue(staff);
  state.selectRows = [{ id: 'row-1', clientId: 'c1', fileUrl: 'credit-reports/k', disputeCycleId: null }];
  state.deletedRows = [{ id: 'row-1' }];
  dbMock.select.mockImplementation(() => queryChain(state.selectRows));
  txMock.delete.mockImplementation(() => queryChain(state.deletedRows));
  txMock.select.mockReset();
  txMock.select.mockImplementation(() => queryChain(state.selectRows));
  txMock.update.mockImplementation(() => queryChain(state.deletedRows));
  dbMock.transaction.mockImplementation(async (callback: (tx: typeof txMock) => unknown) => callback(txMock));
});

type DeleteCase = [string, string, () => Promise<Response>, Record<string, unknown>];

const deletes: DeleteCase[] = [
  // A client DELETE archives (soft): the row and its CROA and billing records stay.
  ['clients/[id]', 'client_record', async () => (await import('@/app/api/workspace/clients/[id]/route')).DELETE(del('/api/workspace/clients/row-1'), ctx('row-1')), { action: 'client_record.archived' }],
  ['credit-reports/[id]', 'credit_report', async () => {
    // The locked report row, then no charge, no engagement and no dispute citing it.
    txMock.select.mockImplementationOnce(() => queryChain(state.selectRows)).mockImplementationOnce(() => queryChain([])).mockImplementationOnce(() => queryChain([])).mockImplementationOnce(() => queryChain([])).mockImplementationOnce(() => queryChain([]));
    return (await import('@/app/api/workspace/credit-reports/[id]/route')).DELETE(del('/api/workspace/credit-reports/row-1'), ctx('row-1'));
  }, { action: 'credit_report.deleted' }],
  ['disputes/[id]', 'dispute', async () => (await import('@/app/api/workspace/disputes/[id]/route')).DELETE(del('/api/workspace/disputes/row-1'), ctx('row-1')), { action: 'dispute.deleted' }],
  ['agreements/[id] (template)', 'agreement_template', async () => (await import('@/app/api/workspace/agreements/[id]/route')).DELETE(del('/api/workspace/agreements/row-1'), ctx('row-1')), { action: 'agreement_template.deleted' }],
  ['agreements/[id] (client agreement)', 'client_agreement', async () => {
    // The agreement row, then no acknowledged disclosure.
    txMock.select.mockImplementationOnce(() => queryChain(state.selectRows)).mockImplementationOnce(() => queryChain([]));
    return (await import('@/app/api/workspace/agreements/[id]/route')).DELETE(del('/api/workspace/agreements/row-1?type=agreement'), ctx('row-1'));
  }, { action: 'client_agreement.deleted' }],
  ['tasks/[id]', 'task', async () => (await import('@/app/api/workspace/tasks/[id]/route')).DELETE(del('/api/workspace/tasks/row-1'), ctx('row-1')), { action: 'task.deleted' }],
  ['notes/[id]', 'client_note', async () => (await import('@/app/api/workspace/notes/[id]/route')).DELETE(del('/api/workspace/notes/row-1'), ctx('row-1')), { action: 'client_note.deleted' }],
];

describe('workspace DELETE handlers write admin_activity_log in the same transaction', () => {
  it.each(deletes)('%s logs a %s deletion', async (_name, subjectType, call, expected) => {
    const response = await call();
    expect(response.status).toBe(200);
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
    expect(recordAdminActivityMock).toHaveBeenCalledWith(txMock, expect.objectContaining({
      actorUserId: 'staff-1',
      subjectType,
      subjectId: 'row-1',
      ...expected,
    }));
    expect(dbMock.delete).not.toHaveBeenCalled();
  });

  it.each(deletes)('%s returns 500 and does not report success when the audit write fails', async (_name, _subject, call) => {
    recordAdminActivityMock.mockRejectedValueOnce(new Error('audit down'));
    const response = await call();
    expect(response.status).toBe(500);
  });
});

describe('DELETE /api/workspace/credit-reports/[id] protects billing proof', () => {
  const call = async () => (await import('@/app/api/workspace/credit-reports/[id]/route')).DELETE(del('/api/workspace/credit-reports/row-1'), ctx('row-1'));
  const dialect = new PgDialect();
  const sqlOf = (chain: unknown) => JSON.stringify((chain as { where: { mock: { calls: unknown[][] } } }).where.mock.calls[0]?.[0] ? dialect.sqlToQuery((chain as { where: { mock: { calls: unknown[][] } } }).where.mock.calls[0][0] as never) : null);

  it('returns 409 and deletes nothing when a deletion charge cites the report', async () => {
    const reportChain = queryChain(state.selectRows);
    txMock.select.mockImplementationOnce(() => reportChain).mockImplementationOnce(() => queryChain([{ id: 'dc-1' }]));
    const response = await call();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'REPORT_REFERENCED' });
    expect(reportChain.for).toHaveBeenCalledWith('update');
    expect(txMock.delete).not.toHaveBeenCalled();
    expect(recordAdminActivityMock).not.toHaveBeenCalled();
    expect(deleteFromR2Mock).not.toHaveBeenCalled();
  });

  it('checks the proof, baseline and reinsertion columns of every charge status', async () => {
    const chargeChain = queryChain([{ id: 'dc-1' }]);
    txMock.select.mockImplementationOnce(() => queryChain(state.selectRows)).mockImplementationOnce(() => chargeChain);
    await call();
    const text = sqlOf(chargeChain);
    expect(text).toContain('proof_report_id');
    expect(text).toContain('baseline_report_id');
    expect(text).toContain('reinsertion_report_id');
    expect(text).not.toContain('status');
  });

  it('returns 409 when an engagement cites the report as its results verification', async () => {
    const engagementChain = queryChain([{ id: 'eng-1' }]);
    txMock.select.mockImplementationOnce(() => queryChain(state.selectRows)).mockImplementationOnce(() => queryChain([])).mockImplementationOnce(() => engagementChain);
    const response = await call();
    expect(response.status).toBe(409);
    expect(sqlOf(engagementChain)).toContain('results_verification_report_id');
    expect(txMock.delete).not.toHaveBeenCalled();
    expect(deleteFromR2Mock).not.toHaveBeenCalled();
  });

  it('returns 409 REPORT_HAS_DISPUTES and deletes nothing when a dispute cites one of the report\'s negative items', async () => {
    const disputeChain = queryChain([{ id: 'd-1' }]);
    txMock.select
      .mockImplementationOnce(() => queryChain(state.selectRows))
      .mockImplementationOnce(() => queryChain([]))
      .mockImplementationOnce(() => queryChain([]))
      .mockImplementationOnce(() => queryChain([]))
      .mockImplementationOnce(() => disputeChain);
    const response = await call();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'REPORT_HAS_DISPUTES' });
    const text = sqlOf(disputeChain);
    expect(text).toContain('negative_item_id');
    expect(txMock.delete).not.toHaveBeenCalled();
    expect(recordAdminActivityMock).not.toHaveBeenCalled();
    expect(deleteFromR2Mock).not.toHaveBeenCalled();
  });

  it('locks the report\'s negative items FOR UPDATE after the report row and before the dispute check, so a concurrent dispute insert waits', async () => {
    const reportChain = queryChain(state.selectRows);
    const itemLockChain = queryChain([{ id: 'ni-1' }]);
    const disputeChain = queryChain([]);
    txMock.select
      .mockImplementationOnce(() => reportChain)
      .mockImplementationOnce(() => queryChain([]))
      .mockImplementationOnce(() => queryChain([]))
      .mockImplementationOnce(() => itemLockChain)
      .mockImplementationOnce(() => disputeChain);
    const response = await call();
    expect(response.status).toBe(200);
    expect(reportChain.for).toHaveBeenCalledWith('update');
    expect(itemLockChain.for).toHaveBeenCalledWith('update');
    expect(sqlOf(itemLockChain)).toContain('credit_report_id');
    expect(txMock.select.mock.invocationCallOrder[3]).toBeLessThan(txMock.select.mock.invocationCallOrder[4]);
    expect(disputeChain.limit).toHaveBeenCalled();
  });

  it('returns 409 REPORT_PROCESSING and deletes nothing while a fresh parse lock is held', async () => {
    state.selectRows = [{ id: 'row-1', clientId: 'c1', fileUrl: 'credit-reports/k', parseStartedAt: new Date(Date.now() - 60_000) }];
    const response = await call();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'REPORT_PROCESSING' });
    expect(txMock.delete).not.toHaveBeenCalled();
    expect(deleteFromR2Mock).not.toHaveBeenCalled();
  });

  it('deletes a report whose parse lock is over 30 minutes old (presumed dead)', async () => {
    state.selectRows = [{ id: 'row-1', clientId: 'c1', fileUrl: 'credit-reports/k', parseStartedAt: new Date(Date.now() - 31 * 60 * 1000) }];
    txMock.select.mockImplementationOnce(() => queryChain(state.selectRows)).mockImplementationOnce(() => queryChain([])).mockImplementationOnce(() => queryChain([])).mockImplementationOnce(() => queryChain([])).mockImplementationOnce(() => queryChain([]));
    expect((await call()).status).toBe(200);
  });

  it('returns 404 for an unknown report', async () => {
    txMock.select.mockImplementationOnce(() => queryChain([]));
    expect((await call()).status).toBe(404);
    expect(txMock.delete).not.toHaveBeenCalled();
  });

  it('removes the compliance items, negative items, accounts and profiles before the report, then the stored file', async () => {
    const tables: unknown[] = [];
    txMock.select.mockImplementationOnce(() => queryChain(state.selectRows)).mockImplementationOnce(() => queryChain([])).mockImplementationOnce(() => queryChain([])).mockImplementationOnce(() => queryChain([])).mockImplementationOnce(() => queryChain([]));
    txMock.delete.mockImplementation((table: unknown) => { tables.push(table); return queryChain([]); });
    const schema = await import('@/db/schema');
    const response = await call();
    expect(response.status).toBe(200);
    expect(tables).toEqual([schema.fcraComplianceItems, schema.negativeItems, schema.creditAccounts, schema.consumerProfiles, schema.creditReports]);
    expect(deleteFromR2Mock).toHaveBeenCalledWith('credit-reports/k');
  });
});

describe('lead and message-attachment DELETE handlers audit in the same transaction', () => {
  const leadId = '6f1c2a8e-4b5d-4e7f-9a1b-2c3d4e5f6a7b';
  const leadDelete = async () => (await import('@/app/api/workspace/leads/[id]/route')).DELETE(del(`/api/workspace/leads/${leadId}`), ctx(leadId));
  const attachmentDelete = async () => (await import('@/app/api/workspace/messages/attachments/route')).DELETE(del('/api/workspace/messages/attachments?id=row-1'));

  beforeEach(() => {
    state.selectRows = [{ id: 'row-1', messageId: 'm1', fileUrl: 'message-attachments/k' }];
    state.deletedRows = [{ id: leadId }];
  });

  it('leads/[id] logs a lead deletion via the transaction', async () => {
    const response = await leadDelete();
    expect(response.status).toBe(204);
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
    expect(recordAdminActivityMock).toHaveBeenCalledWith(txMock, expect.objectContaining({
      actorUserId: 'staff-1', action: 'lead.deleted', subjectType: 'lead', subjectId: leadId,
    }));
    expect(dbMock.delete).not.toHaveBeenCalled();
  });

  it('leads/[id] returns 500 when the audit write fails', async () => {
    recordAdminActivityMock.mockRejectedValueOnce(new Error('audit down'));
    expect((await leadDelete()).status).toBe(500);
  });

  it('messages/attachments logs the deletion and removes the R2 object after commit', async () => {
    const order: string[] = [];
    dbMock.transaction.mockImplementation(async (callback: (tx: typeof txMock) => unknown) => {
      const result = await callback(txMock);
      order.push('commit');
      return result;
    });
    deleteFromR2Mock.mockImplementation(async () => { order.push('r2'); });
    const response = await attachmentDelete();
    expect(response.status).toBe(200);
    expect(recordAdminActivityMock).toHaveBeenCalledWith(txMock, expect.objectContaining({
      actorUserId: 'staff-1', action: 'message_attachment.deleted', subjectType: 'message_attachment', subjectId: 'row-1',
    }));
    expect(deleteFromR2Mock).toHaveBeenCalledWith('message-attachments/k');
    expect(order).toEqual(['commit', 'r2']);
    expect(dbMock.delete).not.toHaveBeenCalled();
  });

  it('messages/attachments keeps the R2 object and returns 500 when the audit write fails', async () => {
    recordAdminActivityMock.mockRejectedValueOnce(new Error('audit down'));
    expect((await attachmentDelete()).status).toBe(500);
    expect(deleteFromR2Mock).not.toHaveBeenCalled();
  });

  it('messages/attachments still succeeds when the R2 delete fails after commit', async () => {
    deleteFromR2Mock.mockRejectedValueOnce(new Error('r2 down'));
    expect((await attachmentDelete()).status).toBe(200);
  });
});

describe('GET /api/workspace/disputes/[id] audits letter reads', () => {
  const get = () => new NextRequest('http://localhost/api/workspace/disputes/d1', { headers: { 'x-request-id': 'req-9' } });
  const dispute = (letterContent: string | null) => ({
    id: 'd1', clientId: 'c1', negativeItemId: null, letterContent, bureau: 'experian', status: 'draft',
  });

  it('records a sensitive read when the dispute has letter content', async () => {
    dbMock.select
      .mockImplementationOnce(() => queryChain([dispute('Dear Experian...')]))
      .mockImplementation(() => queryChain([{ id: 'c1', firstName: 'x', lastName: 'y' }]));
    const { GET } = await import('@/app/api/workspace/disputes/[id]/route');
    const response = await GET(get(), ctx('d1'));
    expect(response.status).toBe(200);
    expect(recordSensitiveReadMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({
      kind: 'dispute_letter', disputeId: 'd1', actorUserId: 'staff-1', requestId: 'req-9',
    }));
  });

  it('does not record a read when there is no letter', async () => {
    dbMock.select
      .mockImplementationOnce(() => queryChain([dispute(null)]))
      .mockImplementation(() => queryChain([{ id: 'c1', firstName: 'x', lastName: 'y' }]));
    const { GET } = await import('@/app/api/workspace/disputes/[id]/route');
    expect((await GET(get(), ctx('d1'))).status).toBe(200);
    expect(recordSensitiveReadMock).not.toHaveBeenCalled();
  });

  it('fails closed with 500 and no letter when the audit write fails', async () => {
    dbMock.select
      .mockImplementationOnce(() => queryChain([dispute('Dear Experian...')]))
      .mockImplementation(() => queryChain([{ id: 'c1', firstName: 'x', lastName: 'y' }]));
    recordSensitiveReadMock.mockRejectedValue(new Error('audit down'));
    const { GET } = await import('@/app/api/workspace/disputes/[id]/route');
    const response = await GET(get(), ctx('d1'));
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain('Dear Experian');
  });
});

describe('client agreement DELETE never removes a CROA record', () => {
  it.each(['signed', 'cancelled'])('refuses to delete a %s agreement with 409 and writes nothing', async (status) => {
    state.selectRows = [{ status }];
    const { DELETE } = await import('@/app/api/workspace/agreements/[id]/route');
    const response = await DELETE(del('/api/workspace/agreements/row-1?type=agreement'), ctx('row-1'));
    expect(response.status).toBe(409);
    expect(txMock.delete).not.toHaveBeenCalled();
    expect(recordAdminActivityMock).not.toHaveBeenCalled();
  });

  it('refuses to delete an unsigned agreement that has an acknowledged disclosure, with 409 and nothing written', async () => {
    txMock.select.mockImplementationOnce(() => queryChain([{ status: 'draft' }])).mockImplementationOnce(() => queryChain([{ id: 'ack-1' }]));
    const { DELETE } = await import('@/app/api/workspace/agreements/[id]/route');
    const response = await DELETE(del('/api/workspace/agreements/row-1?type=agreement'), ctx('row-1'));
    expect(response.status).toBe(409);
    expect(txMock.delete).not.toHaveBeenCalled();
    expect(recordAdminActivityMock).not.toHaveBeenCalled();
  });

  it('deletes only unacknowledged disclosures so a concurrent acknowledgment is never removed', async () => {
    txMock.select.mockImplementationOnce(() => queryChain([{ status: 'draft' }])).mockImplementationOnce(() => queryChain([]));
    const { DELETE } = await import('@/app/api/workspace/agreements/[id]/route');
    await DELETE(del('/api/workspace/agreements/row-1?type=agreement'), ctx('row-1'));
    const firstDeleteWhere = (txMock.delete.mock.results[0].value as ReturnType<typeof queryChain>).where.mock.calls[0][0];
    const { sql, params } = new PgDialect().sqlToQuery(firstDeleteWhere);
    expect(sql).toContain('"acknowledged"');
    expect(params).toEqual(['row-1', false]);
  });

  it('maps the RESTRICT foreign key error (23503) to 409, not 500', async () => {
    txMock.select.mockImplementationOnce(() => queryChain([{ status: 'draft' }])).mockImplementationOnce(() => queryChain([]));
    txMock.delete
      .mockImplementationOnce(() => queryChain([]))
      .mockImplementationOnce(() => { throw Object.assign(new Error('Failed query'), { cause: { code: '23503' } }); });
    const { DELETE } = await import('@/app/api/workspace/agreements/[id]/route');
    const response = await DELETE(del('/api/workspace/agreements/row-1?type=agreement'), ctx('row-1'));
    expect(response.status).toBe(409);
    expect(recordAdminActivityMock).not.toHaveBeenCalled();
  });

  it('answers 404, not 200, for an agreement that does not exist', async () => {
    txMock.select.mockImplementationOnce(() => queryChain([]));
    const { DELETE } = await import('@/app/api/workspace/agreements/[id]/route');
    const response = await DELETE(del('/api/workspace/agreements/missing?type=agreement'), ctx('missing'));
    expect(response.status).toBe(404);
    expect(txMock.delete).not.toHaveBeenCalled();
  });

  it('deletes an unsigned agreement after its disclosures (RESTRICT foreign key)', async () => {
    txMock.select.mockImplementationOnce(() => queryChain([{ status: 'draft' }])).mockImplementationOnce(() => queryChain([]));
    const { DELETE } = await import('@/app/api/workspace/agreements/[id]/route');
    const response = await DELETE(del('/api/workspace/agreements/row-1?type=agreement'), ctx('row-1'));
    expect(response.status).toBe(200);
    expect(txMock.delete).toHaveBeenCalledTimes(2);
  });
});
