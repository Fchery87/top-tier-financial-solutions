import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const dbMock = vi.hoisted(() => ({ select: vi.fn() }));

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/client-display-identity', () => ({ decryptClientName: () => ({ fullName: 'Pat Doe' }) }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
const recordSensitiveReadMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: recordSensitiveReadMock }));

const context = { params: Promise.resolve({ id: 'c1' }) };
const get = () => new NextRequest('http://localhost/api/workspace/clients/c1/compare-reports');

const report = (id: string, review: string | null, uploaded: string) => ({
  id, clientId: 'c1', parseStatus: 'completed', parserReviewStatus: review, uploadedAt: new Date(uploaded), bureau: null, reportDate: null,
});
const item = (id: string, creditorName: string, extra: Record<string, unknown> = {}) => ({
  id, creditorName, itemType: 'collection', bureau: 'transunion', amount: 1000, riskSeverity: 'high',
  experianStatus: null, equifaxStatus: null, transunionStatus: 'open', ...extra,
});
const account = (id: string, creditorName: string, balance = 1000) => ({ id, creditorName, accountType: 'collection', balance });

function load(olderReview: string | null, newerReview: string | null, corrections: object[] = []) {
  const older = report('old', olderReview, '2026-01-01T00:00:00Z');
  const newer = report('new', newerReview, '2026-03-01T00:00:00Z');
  const results: unknown[] = [
    [{ id: 'c1', firstName: 'x', lastName: 'y' }],
    [newer, older],
    [older],
    [newer],
    [item('o1', 'Midland'), item('o2', 'Portfolio'), item('o3', 'Capital One')],
    [account('oa1', 'Midland'), account('oa2', 'Portfolio')],
    [item('n2', 'Portfolio', { amount: 2000 }), item('n3', 'Capital One'), item('n4', 'LVNV')],
    [account('na2', 'Portfolio', 3000), account('na3', 'LVNV')],
    corrections, corrections,
    [],
  ];
  dbMock.select.mockImplementation(() => queryChain(results.shift()));
}

describe('compare-reports route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  it('refuses without clients:read', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { GET } = await import('@/app/api/workspace/clients/[id]/compare-reports/route');
    const response = await GET(get(), context);
    expect(requireCapabilityMock).toHaveBeenCalledWith('clients:read');
    expect(response.status).toBe(403);
  });

  it('returns 409 with the review code unless both pulls are parser-approved', async () => {
    load('approved', 'needs_review');
    const { GET } = await import('@/app/api/workspace/clients/[id]/compare-reports/route');
    const response = await GET(get(), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'Both report pulls must be parser-approved before comparison.',
      code: 'CREDIT_REPORT_PULL_REVIEW_REQUIRED',
    });
  });

  it('compares the two newest pulls when both are approved', async () => {
    load('approved', 'approved');
    const { GET } = await import('@/app/api/workspace/clients/[id]/compare-reports/route');
    const response = await GET(get(), context);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.older_report.id).toBe('old');
    expect(body.newer_report.id).toBe('new');
    expect(body.comparison).toMatchObject({
      items_removed: [expect.objectContaining({ id: 'o1', creditor_name: 'Midland' })],
      items_removed_count: 1,
      items_added: [expect.objectContaining({ id: 'n4', creditor_name: 'LVNV' })],
      items_added_count: 1,
      accounts_removed: ['midland|collection'],
      accounts_added: ['lvnv|collection'],
      debt_change: 2000,
      summary: { is_improvement: false, net_items_removed: 0, has_wins: true },
      score_changes: null,
    });
  });

  it('uses live staff corrections for both display and debt', async () => {
    load('approved', 'approved', [
      { targetKind: 'negative_item', targetId: 'n4', field: 'creditor_name', correctedValue: 'Corrected Bank', supersededAt: null },
      { targetKind: 'credit_account', targetId: 'na3', field: 'balance', correctedValue: '1500', supersededAt: null },
    ]);
    const { GET } = await import('@/app/api/workspace/clients/[id]/compare-reports/route');
    const response = await GET(get(), context);
    expect((await response.json()).comparison).toMatchObject({ items_added: [{ creditor_name: 'Corrected Bank' }], debt_change: 2500 });
  });

  it('returns 404 when a requested report belongs to another client, before reading its items', async () => {
    const newer = report('new', 'approved', '2026-03-01T00:00:00Z');
    const results: unknown[] = [
      [{ id: 'c1', firstName: 'x', lastName: 'y' }],
      [newer, report('old', 'approved', '2026-01-01T00:00:00Z')],
      [], // report1=foreign is not one of c1's reports
      [newer],
    ];
    dbMock.select.mockImplementation(() => queryChain(results.shift()));
    const { GET } = await import('@/app/api/workspace/clients/[id]/compare-reports/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/clients/c1/compare-reports?report1=foreign&report2=new'), context);
    expect(response.status).toBe(404);
    expect(dbMock.select).toHaveBeenCalledTimes(4);
    expect(recordSensitiveReadMock).not.toHaveBeenCalled();
  });

  it('audits the read of both reports before returning the comparison', async () => {
    load('approved', 'approved');
    const { GET } = await import('@/app/api/workspace/clients/[id]/compare-reports/route');
    const response = await GET(get(), context);
    expect(response.status).toBe(200);
    expect(recordSensitiveReadMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({ kind: 'credit_report', creditReportId: 'old', actorUserId: adminUser.id }));
    expect(recordSensitiveReadMock).toHaveBeenCalledWith(dbMock, expect.objectContaining({ kind: 'credit_report', creditReportId: 'new' }));
  });

  it('fails closed with 500 when the audit write fails', async () => {
    load('approved', 'approved');
    recordSensitiveReadMock.mockRejectedValue(new Error('audit down'));
    const { GET } = await import('@/app/api/workspace/clients/[id]/compare-reports/route');
    const response = await GET(get(), context);
    expect(response.status).toBe(500);
  });
});
