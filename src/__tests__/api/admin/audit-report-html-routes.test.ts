import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { REPORT_CSP } from '@/lib/safe-html';

// Route-level checks: CSP header and decrypted phone.
const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const generateMock = vi.hoisted(() => vi.fn());
const authMock = vi.hoisted(() => ({ api: { getSession: vi.fn() } }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: vi.fn() }));
vi.mock('@/lib/auth', () => ({ auth: authMock }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/client-display-identity', () => ({ decryptClientName: () => ({ fullName: 'A B', firstName: 'A', lastName: 'B' }) }));
vi.mock('@/lib/db-encryption', () => ({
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

  it('portal view route sends the CSP headers', async () => {
    authMock.api.getSession.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.select.mockReturnValueOnce(chain([{ id: 'c1' }])).mockReturnValueOnce(chain([{ reportHtml: '<p>stored</p>' }]));
    const { GET } = await import('@/app/api/portal/audit-report/view/route');
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBe(REPORT_CSP);
  });
});
