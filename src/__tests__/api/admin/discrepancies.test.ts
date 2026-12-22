import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
}));

const authMock = vi.hoisted(() => ({
  api: {
    getSession: vi.fn(),
  },
}));

const adminAuthMock = vi.hoisted(() => ({
  getUserRole: vi.fn(),
}));

const drizzleOrmMock = vi.hoisted(() => ({
  eq: vi.fn((...args: unknown[]) => ({ op: 'eq', args })),
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  isNull: vi.fn((...args: unknown[]) => ({ op: 'isNull', args })),
}));

function mockDiscrepancyQuery(rows: unknown[]) {
  dbMock.select.mockReturnValue({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(rows),
    }),
  });
}

vi.mock('@/db/client', () => ({
  db: dbMock,
}));

vi.mock('@/lib/auth', () => ({
  auth: authMock,
}));

// The staff user under test has enrolled in MFA (required for team roles).
vi.mock('@/lib/mfa-status', () => ({ getTwoFactorEnabled: vi.fn(async () => true) }));
vi.mock('@/lib/admin-auth', () => adminAuthMock);

vi.mock('next/headers', () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  eq: drizzleOrmMock.eq,
  and: drizzleOrmMock.and,
  isNull: drizzleOrmMock.isNull,
}));

describe('GET /api/workspace/disputes/discrepancies', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    authMock.api.getSession.mockResolvedValue({ user: { id: 'admin-1', email: 'admin@example.com' } });
    adminAuthMock.getUserRole.mockResolvedValue('super_admin');
  });

  it('keeps clientId-only behavior while allowing optional reportId filtering', async () => {
    const { GET } = await import('@/app/api/workspace/disputes/discrepancies/route');

    mockDiscrepancyQuery([
      {
        id: 'disc-1',
        clientId: 'client-1',
        creditReportId: 'report-a',
        discrepancyType: 'account_balance',
        field: 'balance',
        creditorName: 'Capital Bank',
        accountNumber: '***1111',
        valueTransunion: '500',
        valueExperian: '900',
        valueEquifax: null,
        severity: 'medium',
        isDisputable: true,
        disputeRecommendation: 'Balance differs across bureaus within this report pull.',
        resolvedAt: null,
      },
      {
        id: 'disc-2',
        clientId: 'client-1',
        creditReportId: 'report-b',
        discrepancyType: 'account_balance',
        field: 'balance',
        creditorName: 'Capital Bank',
        accountNumber: '***1111',
        valueTransunion: '700',
        valueExperian: '800',
        valueEquifax: null,
        severity: 'medium',
        isDisputable: true,
        disputeRecommendation: 'Balance differs across bureaus within this report pull.',
        resolvedAt: null,
      },
    ]);

    const clientOnlyResponse = await GET(new NextRequest('http://localhost/api/workspace/disputes/discrepancies?clientId=client-1'));
    const clientOnlyBody = await clientOnlyResponse.json();

    expect(clientOnlyResponse.status).toBe(200);
    expect(clientOnlyBody.discrepancies).toHaveLength(2);
    expect(drizzleOrmMock.eq).toHaveBeenCalledWith(expect.anything(), 'client-1');
    expect(drizzleOrmMock.eq).not.toHaveBeenCalledWith(expect.anything(), 'report-a');

    vi.resetAllMocks();
    authMock.api.getSession.mockResolvedValue({ user: { id: 'admin-1', email: 'admin@example.com' } });
    adminAuthMock.getUserRole.mockResolvedValue('super_admin');

    mockDiscrepancyQuery([
      {
        id: 'disc-1',
        clientId: 'client-1',
        creditReportId: 'report-a',
        discrepancyType: 'account_balance',
        field: 'balance',
        creditorName: 'Capital Bank',
        accountNumber: '***1111',
        valueTransunion: '500',
        valueExperian: '900',
        valueEquifax: null,
        severity: 'medium',
        isDisputable: true,
        disputeRecommendation: 'Balance differs across bureaus within this report pull.',
        resolvedAt: null,
      },
    ]);

    const reportFilteredResponse = await GET(new NextRequest('http://localhost/api/workspace/disputes/discrepancies?clientId=client-1&reportId=report-a'));
    const reportFilteredBody = await reportFilteredResponse.json();

    expect(reportFilteredResponse.status).toBe(200);
    expect(reportFilteredBody.discrepancies).toHaveLength(1);
    expect(drizzleOrmMock.eq).toHaveBeenCalledWith(expect.anything(), 'report-a');
    expect(reportFilteredBody.discrepancies[0]).toMatchObject({ creditReportId: 'report-a' });
  }, 30000);
  it('does not recommend a dispute for an account present on some bureaus and absent on others', async () => {
    const { GET } = await import('@/app/api/workspace/disputes/discrepancies/route');
    mockDiscrepancyQuery([
      {
        id: 'disc-m', clientId: 'client-1', creditReportId: 'report-a', discrepancyType: 'account_missing', field: null,
        creditorName: 'Capital Bank', accountNumber: '***1111', valueTransunion: 'present', valueExperian: null, valueEquifax: null,
        severity: 'low', isDisputable: true, disputeRecommendation: 'Missing on Experian.', resolvedAt: null,
      },
      {
        id: 'disc-b', clientId: 'client-1', creditReportId: 'report-a', discrepancyType: 'account_balance', field: 'balance',
        creditorName: 'Capital Bank', accountNumber: '***1111', valueTransunion: '500', valueExperian: '900', valueEquifax: null,
        severity: 'medium', isDisputable: true, disputeRecommendation: 'Balances differ.', resolvedAt: null,
      },
    ]);

    const body = await (await GET(new NextRequest('http://localhost/api/workspace/disputes/discrepancies?clientId=client-1'))).json();

    const missing = body.discrepancies.find((entry: { id: string }) => entry.id === 'disc-m');
    expect(missing.suggestedReasonCode).toBeNull();
    expect(missing.isDisputable).toBe(false);
    expect(missing.bureausAffected).toEqual([]);
    expect(body.summary.disputable).toBe(1);
    const balance = body.discrepancies.find((entry: { id: string }) => entry.id === 'disc-b');
    expect(balance.suggestedReasonCode).toBe('balance_discrepancy');
  });
});

describe('POST /api/workspace/disputes/discrepancies resolve', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    authMock.api.getSession.mockResolvedValue({ user: { id: 'admin-1', email: 'admin@example.com' } });
    adminAuthMock.getUserRole.mockResolvedValue('super_admin');
  });

  it("refuses another client's discrepancy with 404 and writes nothing", async () => {
    const { POST } = await import('@/app/api/workspace/disputes/discrepancies/route');
    const limitRows = (rows: unknown[]) => ({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }) }) });
    // The client exists, but the client-scoped lookup of another client's row finds nothing.
    const discrepancyWhere = vi.fn((_predicate: unknown) => ({ limit: vi.fn().mockResolvedValue([]) }));
    dbMock.select.mockReturnValueOnce(limitRows([{ id: 'client-2' }])).mockReturnValueOnce({ from: () => ({ where: discrepancyWhere }) });

    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/discrepancies', {
      method: 'POST',
      body: JSON.stringify({ discrepancyId: 'disc-of-client-1', clientId: 'client-2' }),
    }));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Discrepancy not found' });
    // The lookup's own predicate carries both conditions: the id alone would return another client's row.
    const { bureauDiscrepancies } = await import('@/db/schema');
    expect(discrepancyWhere.mock.calls[0]?.[0]).toEqual({ op: 'and', args: [
      { op: 'eq', args: [bureauDiscrepancies.id, 'disc-of-client-1'] },
      { op: 'eq', args: [bureauDiscrepancies.clientId, 'client-2'] },
    ] });
    // No update mock exists on the db: a write would have thrown and answered 500.
  }, 30000);
});
