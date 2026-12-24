import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { REPORT_CSP } from '@/lib/safe-html';

// Route-level checks: CSP header and decrypted phone.
const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const generateMock = vi.hoisted(() => vi.fn());
const authMock = vi.hoisted(() => ({ api: { getSession: vi.fn() } }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: vi.fn() }));
vi.mock('@/lib/auth', () => ({ auth: authMock }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/client-display-identity', () => ({ decryptClientName: () => ({ fullName: 'A B', firstName: 'A', lastName: 'B' }) }));
vi.mock('@/lib/db-encryption', async (original) => ({
  ...await original<typeof import('@/lib/db-encryption')>(),
  DECRYPTION_FAILED: '[decryption-failed]',
  decryptClientData: vi.fn((data: Record<string, unknown>) => ({ ...data, phone: data.phone === 'cipher-phone' ? '(555) 010-0000' : data.phone })),
}));
vi.mock('@/lib/audit-report', () => ({ calculateProjectedScoreIncrease: vi.fn(() => 0), generateAuditReportHTML: generateMock }));
vi.mock('@/lib/audit-report-release', () => ({ releasedAuditReportCondition: vi.fn(() => 'cond') }));

function chain(rows: unknown[]) {
  const result = Promise.resolve(rows);
  const node = result as unknown as Record<string, unknown>;
  for (const key of ['from', 'where', 'orderBy', 'limit']) node[key] = vi.fn(() => node);
  return node;
}

describe('report HTML routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
    generateMock.mockReturnValue('<html>report</html>');
  });

  it('workspace simple report decrypts the phone and sends the CSP headers', async () => {
    dbMock.select.mockReturnValue(chain([{ id: 'c1', firstName: 'x', lastName: 'y', email: 'e@x.com', phone: 'cipher-phone' }]));
    const { GET } = await import('@/app/api/workspace/clients/[id]/audit-report/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/clients/c1/audit-report?type=simple'), { params: Promise.resolve({ id: 'c1' }) });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBe(REPORT_CSP);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(generateMock).toHaveBeenCalledWith(expect.objectContaining({ client: expect.objectContaining({ phone: '(555) 010-0000' }) }));
  });

  it.each(['GET', 'POST'] as const)('%s uses decrypted creditors in the preview and draft HTML', async method => {
    const { encryptNegativeItemData, encryptCreditAccountData } = await import('@/lib/db-encryption');
    const { clients, creditAccounts, negativeItems } = await import('@/db/schema');
    const rows = new Map<unknown, unknown[]>([
      [clients, [{ id: 'c1' }]],
      [negativeItems, [encryptNegativeItemData({ id: 'n', creditorName: 'Bank One' })]],
      [creditAccounts, [encryptCreditAccountData({ id: 'a', creditorName: 'Bank Two' })]],
    ]);
    dbMock.select.mockImplementation(() => ({ from: (table: unknown) => chain(rows.get(table) ?? []) }));
    const values = vi.fn();
    dbMock.insert.mockReturnValue({ values });
    generateMock.mockImplementation(data => `${data.negativeItems[0].creditorName}/${data.accounts[0].creditorName}`);
    const routes = await import('@/app/api/workspace/clients/[id]/audit-report/route');
    const response = await routes[method](new NextRequest('http://localhost/api/workspace/clients/c1/audit-report?type=simple', { method }), { params: Promise.resolve({ id: 'c1' }) });
    expect(response.ok).toBe(true);
    if (method === 'GET') expect(await response.text()).toBe('Bank One/Bank Two');
    else {
      const { readableReportHtml } = await import('@/lib/db-encryption');
      const stored = values.mock.calls[0][0].reportHtml;
      expect(stored).not.toContain('Bank');
      expect(readableReportHtml(stored)).toBe('Bank One/Bank Two');
    }
  });

  it.each(['GET', 'POST'] as const)('%s derives the summary counts from corrected item types, not the stale analysis', async method => {
    const { encryptNegativeItemData } = await import('@/lib/db-encryption');
    const { clients, creditAnalyses, itemCorrections, negativeItems } = await import('@/db/schema');
    const rows = new Map<unknown, unknown[]>([
      [clients, [{ id: 'c1' }]],
      [creditAnalyses, [{ derogatoryCount: 1, collectionsCount: 1, latePaymentCount: 0 }]],
      [negativeItems, [encryptNegativeItemData({ id: 'n', itemType: 'collection', creditorName: 'Bank One' })]],
      [itemCorrections, [{ id: 'k', targetKind: 'negative_item', targetId: 'n', field: 'item_type', originalValue: 'collection', correctedValue: 'late_payment',
        reason: 'Parser misread', createdById: 'u1', createdAt: new Date('2026-12-01'), supersededAt: null }]],
    ]);
    dbMock.select.mockImplementation(() => ({ from: (table: unknown) => chain(rows.get(table) ?? []) }));
    dbMock.insert.mockReturnValue({ values: vi.fn() });
    const routes = await import('@/app/api/workspace/clients/[id]/audit-report/route');
    const response = await routes[method](new NextRequest('http://localhost/api/workspace/clients/c1/audit-report?type=simple', { method }), { params: Promise.resolve({ id: 'c1' }) });
    expect(response.ok).toBe(true);
    expect(generateMock).toHaveBeenCalledWith(expect.objectContaining({
      summary: expect.objectContaining({ derogatoryCount: 0, collectionsCount: 0, latePaymentCount: 1 }),
    }));
  });

  it('portal view route sends the CSP headers', async () => {
    authMock.api.getSession.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.select.mockReturnValueOnce(chain([{ id: 'c1' }])).mockReturnValueOnce(chain([{ reportHtml: '<p>stored</p>' }]));
    const { GET } = await import('@/app/api/portal/audit-report/view/route');
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBe(REPORT_CSP);
  });
});
