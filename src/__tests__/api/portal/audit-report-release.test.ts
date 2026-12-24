import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const authMock = vi.hoisted(() => ({ api: { getSession: vi.fn() } }));
const conditionMock = vi.hoisted(() => vi.fn());
const cutoffMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/auth', () => ({ auth: authMock }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/audit-report-release', () => ({ releasedAuditReportCondition: conditionMock, releasedScoreCutoff: cutoffMock }));
vi.mock('@/lib/client-display-identity', () => ({ decryptClientName: () => ({ fullName: 'A B', firstName: 'A', lastName: 'B' }) }));

const r1 = { reportHtml: '<p>R1 stored</p>', scoreTransunion: 600, scoreExperian: 610, scoreEquifax: 620, releasedAt: new Date('2027-01-01'), generatedAt: new Date('2026-12-31') };

describe('portal audit report release gate', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    authMock.api.getSession.mockResolvedValue({ user: { id: 'user-1' } });
    conditionMock.mockReturnValue('released-condition');
  });

  it('status route reports no report when only drafts exist', async () => {
    const reports = queryChain([]);
    // Client lookup (portal rule), then the client's name row, then the released report.
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }])).mockReturnValueOnce(queryChain([{ id: 'client-1' }])).mockReturnValueOnce(reports);
    const { GET } = await import('@/app/api/portal/audit-report/route');
    const response = await GET(new NextRequest('http://localhost/api/portal/audit-report'));
    expect(await response.json()).toEqual({ has_report: false });
    expect(reports.where).toHaveBeenCalledWith('released-condition');
    expect(dbMock.select).toHaveBeenCalledTimes(3);
  });

  it('status route returns only the released row stored scores and date, never live analyses', async () => {
    // Released R1 exists; a newer draft R2 and a newer analysis exist but are never queried.
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }])).mockReturnValueOnce(queryChain([{ id: 'client-1' }])).mockReturnValueOnce(queryChain([r1]));
    const { GET } = await import('@/app/api/portal/audit-report/route');
    const body = await (await GET(new NextRequest('http://localhost/api/portal/audit-report'))).json();
    expect(body).toMatchObject({ has_report: true, report_date: r1.releasedAt.toISOString(), scores: { transunion: 600, experian: 610, equifax: 620 } });
    expect(dbMock.select).toHaveBeenCalledTimes(3);
  });

  it('view route serves the released snapshot HTML only and ignores the live comprehensive type', async () => {
    const reports = queryChain([{ reportHtml: r1.reportHtml }]);
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }])).mockReturnValueOnce(reports);
    const { GET } = await import('@/app/api/portal/audit-report/view/route');
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<p>R1 stored</p>');
    expect(reports.where).toHaveBeenCalledWith('released-condition');
    expect(reports.orderBy).toHaveBeenCalled();
    expect(dbMock.select).toHaveBeenCalledTimes(2);
  });

  it('view route decrypts an encrypted snapshot and refuses an unreadable one', async () => {
    vi.stubEnv('ENCRYPTION_KEY', 'ab'.repeat(32));
    const { encryptReportHtml } = await import('@/lib/db-encryption');
    const stored = encryptReportHtml(r1.reportHtml);
    expect(stored).toMatch(/^v3:/);
    const { GET } = await import('@/app/api/portal/audit-report/view/route');
    const serve = (reportHtml: string) => {
      dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }])).mockReturnValueOnce(queryChain([{ reportHtml }]));
      return GET();
    };

    expect(await (await serve(stored)).text()).toBe('<p>R1 stored</p>');
    const last = stored.endsWith('0') ? '1' : '0';
    const broken = await serve(`${stored.slice(0, -1)}${last}`);
    expect(broken.status).toBe(500);
    expect(await broken.text()).not.toContain('v3:');
    vi.unstubAllEnvs();
  });

  it('view route 404s while nothing is released', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }])).mockReturnValueOnce(queryChain([]));
    const { GET } = await import('@/app/api/portal/audit-report/view/route');
    expect((await GET()).status).toBe(404);
  });
});

describe('portal score history release cutoff', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    authMock.api.getSession.mockResolvedValue({ user: { id: 'user-1' } });
  });

  it('returns nothing before any release', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }]));
    cutoffMock.mockResolvedValue(null);
    const { GET } = await import('@/app/api/portal/score-history/route');
    expect(await (await GET()).json()).toEqual({ history: [], summary: null });
    expect(dbMock.select).toHaveBeenCalledTimes(1);
  });

  it('shows only released snapshots even after an earlier score observation is revised', async () => {
    const { auditReports } = await import('@/db/schema');
    const { releasedAuditReportCondition } = await vi.importActual<typeof import('@/lib/audit-report-release')>('@/lib/audit-report-release');
    conditionMock.mockImplementation(releasedAuditReportCondition);
    const cutoff = new Date('2027-01-01');
    cutoffMock.mockResolvedValue(cutoff);
    const history = queryChain([{ ...r1, id: 'release-1' }]);
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }])).mockReturnValueOnce(history);
    const { GET } = await import('@/app/api/portal/score-history/route');
    const body = await (await GET()).json();
    expect(history.from).toHaveBeenCalledWith(auditReports);
    expect(body.summary).toMatchObject({ current_average: 610, current_scores: { transunion: 600 } });
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const q = new PgDialect().sqlToQuery(history.where.mock.calls[0][0]);
    expect(q.sql).toContain('"released_at" <=');
    expect(q.params).toEqual(expect.arrayContaining(['client-1', 'released', cutoff.toISOString()]));
  });
});
