import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const authMock = vi.hoisted(() => ({ api: { getSession: vi.fn() } }));
const conditionMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/auth', () => ({ auth: authMock }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/audit-report-release', () => ({ releasedAuditReportCondition: conditionMock }));
vi.mock('@/lib/client-display-identity', () => ({ decryptClientName: () => ({ fullName: 'A B', firstName: 'A', lastName: 'B' }) }));

describe('portal audit report release gate', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    authMock.api.getSession.mockResolvedValue({ user: { id: 'user-1' } });
    conditionMock.mockReturnValue('released-condition');
  });

  it('status route reports no report when only drafts exist, hiding scores', async () => {
    const reports = queryChain([]);
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }])).mockReturnValueOnce(reports);
    const { GET } = await import('@/app/api/portal/audit-report/route');
    const response = await GET(new NextRequest('http://localhost/api/portal/audit-report'));
    expect(await response.json()).toEqual({ has_report: false });
    expect(conditionMock).toHaveBeenCalledWith('client-1');
    expect(reports.where).toHaveBeenCalledWith('released-condition');
    expect(dbMock.select).toHaveBeenCalledTimes(2);
  });

  it('status route returns the released report', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'client-1' }]))
      .mockReturnValueOnce(queryChain([{ generatedAt: new Date('2027-01-01') }]))
      .mockReturnValueOnce(queryChain([{ scoreTransunion: 600, scoreExperian: 610, scoreEquifax: 620 }]));
    const { GET } = await import('@/app/api/portal/audit-report/route');
    const body = await (await GET(new NextRequest('http://localhost/api/portal/audit-report'))).json();
    expect(body.has_report).toBe(true);
    expect(body.scores).toEqual({ transunion: 600, experian: 610, equifax: 620 });
  });

  it('view route serves nothing while the report is a draft', async () => {
    const reports = queryChain([]);
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'client-1' }])).mockReturnValueOnce(reports);
    const { GET } = await import('@/app/api/portal/audit-report/view/route');
    const response = await GET(new NextRequest('http://localhost/api/portal/audit-report/view?type=simple'));
    expect(response.status).toBe(404);
    expect(conditionMock).toHaveBeenCalledWith('client-1');
    expect(reports.where).toHaveBeenCalledWith('released-condition');
    expect(dbMock.select).toHaveBeenCalledTimes(2);
  });
});
