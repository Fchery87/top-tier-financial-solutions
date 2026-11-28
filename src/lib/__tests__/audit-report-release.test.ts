import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

import { releaseAuditReport, releasedAuditReportCondition, releasedScoreCutoff } from '@/lib/audit-report-release';

const now = new Date('2027-01-01T00:00:00.000Z');
const input = { reportId: 'r1', actorUserId: 'staff-1', ipAddress: '1.2.3.4', now };
const draft = (o: object = {}) => ({ id: 'r1', clientId: 'c1', releaseStatus: 'draft', serviceEngagementId: 'e1', ...o });

describe('releasedAuditReportCondition', () => {
  it('only selects released reports for the client', () => {
    const query = new PgDialect().sqlToQuery(releasedAuditReportCondition('client-1'));
    expect(query.sql).toContain('"release_status" = $');
    expect(query.params).toEqual(expect.arrayContaining(['client-1', 'released']));
  });
});

describe('releaseAuditReport', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMock.transaction.mockImplementation(async (cb: (tx: typeof dbMock) => unknown) => cb(dbMock));
  });

  it('returns NOT_FOUND for a missing report', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    expect(await releaseAuditReport(input)).toMatchObject({ result: 'rejected', status: 404, code: 'NOT_FOUND' });
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it('rejects a repeat release with ALREADY_RELEASED', async () => {
    const report = queryChain([draft({ releaseStatus: 'released' })]);
    dbMock.select.mockReturnValueOnce(report);
    expect(await releaseAuditReport(input)).toMatchObject({ result: 'rejected', status: 409, code: 'ALREADY_RELEASED' });
    expect(report.for).toHaveBeenCalledWith('update');
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('rejects when the conditional update loses a race', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([draft()]));
    dbMock.update.mockReturnValueOnce(queryChain([]));
    expect(await releaseAuditReport(input)).toMatchObject({ result: 'rejected', code: 'ALREADY_RELEASED' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('releases, records the delivery event and audit row', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([draft()]))
      .mockReturnValueOnce(queryChain([{ serviceType: 'credit_audit', clientId: 'c1' }]))
      .mockReturnValueOnce(queryChain([]));
    const update = queryChain([{ id: 'r1' }]);
    dbMock.update.mockReturnValueOnce(update);
    const inserts = [queryChain(undefined), queryChain(undefined)];
    dbMock.insert.mockReturnValueOnce(inserts[0]).mockReturnValueOnce(inserts[1]);

    const result = await releaseAuditReport(input);
    expect(result).toMatchObject({ result: 'released', servicesRenderedEventId: expect.any(String) });
    expect(update.set).toHaveBeenCalledWith({ releaseStatus: 'released', releasedAt: now, releasedById: 'staff-1' });
    expect(inserts[0].values).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'credit_audit_delivered', serviceEngagementId: 'e1', clientId: 'c1' }));
    expect(inserts[1].values).toHaveBeenCalledWith(expect.objectContaining({ action: 'audit_report_released', performedById: 'staff-1', ipAddress: '1.2.3.4' }));
  });

  it('does not duplicate an existing delivery event', async () => {
    const engagement = queryChain([{ serviceType: 'credit_audit', clientId: 'c1' }]);
    dbMock.select
      .mockReturnValueOnce(queryChain([draft()]))
      .mockReturnValueOnce(engagement)
      .mockReturnValueOnce(queryChain([{ id: 'ev-old' }]));
    dbMock.update.mockReturnValueOnce(queryChain([{ id: 'r1' }]));
    const audit = queryChain(undefined);
    dbMock.insert.mockReturnValueOnce(audit);
    expect(await releaseAuditReport(input)).toEqual({ result: 'released', servicesRenderedEventId: 'ev-old' });
    expect(engagement.for).toHaveBeenCalledWith('update');
    expect(dbMock.insert).toHaveBeenCalledTimes(1);
  });

  it('records no event without a credit audit engagement', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([draft({ serviceEngagementId: null })]));
    dbMock.update.mockReturnValueOnce(queryChain([{ id: 'r1' }]));
    dbMock.insert.mockReturnValueOnce(queryChain(undefined));
    expect(await releaseAuditReport(input)).toEqual({ result: 'released', servicesRenderedEventId: null });
    expect(dbMock.insert).toHaveBeenCalledTimes(1);
  });

  it('records no event for a restoration engagement', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([draft()]))
      .mockReturnValueOnce(queryChain([{ serviceType: 'credit_restoration', clientId: 'c1' }]));
    dbMock.update.mockReturnValueOnce(queryChain([{ id: 'r1' }]));
    dbMock.insert.mockReturnValueOnce(queryChain(undefined));
    expect(await releaseAuditReport(input)).toEqual({ result: 'released', servicesRenderedEventId: null });
  });
});

describe('releasedScoreCutoff', () => {
  beforeEach(() => vi.resetAllMocks());
  it('returns the latest release time, or null when nothing is released', async () => {
    const at = new Date('2027-01-02');
    dbMock.select.mockReturnValueOnce(queryChain([{ releasedAt: at }])).mockReturnValueOnce(queryChain([]));
    expect(await releasedScoreCutoff('c1')).toBe(at);
    expect(await releasedScoreCutoff('c1')).toBeNull();
  });
});
