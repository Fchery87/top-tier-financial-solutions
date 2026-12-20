import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// The comprehensive report needs the IdentityIQ parser's extended sections; any other parse falls back to the simple report.
const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn() }));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const simpleMock = vi.hoisted(() => vi.fn());
const comprehensiveMock = vi.hoisted(() => vi.fn());
const parseMock = vi.hoisted(() => vi.fn());
const fileMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: vi.fn() }));
vi.mock('@/lib/client-display-identity', () => ({ decryptClientName: () => ({ fullName: 'A B', firstName: 'A', lastName: 'B' }) }));
vi.mock('@/lib/audit-report', () => ({ calculateProjectedScoreIncrease: vi.fn(() => 0), generateAuditReportHTML: simpleMock }));
vi.mock('@/lib/credit-analysis-report', () => ({ generateCreditAnalysisReportHTML: comprehensiveMock }));
vi.mock('@/lib/parsers/html-parser', () => ({ parseHtmlCreditReport: parseMock }));
vi.mock('@/lib/r2-storage', () => ({ getFileFromR2: fileMock }));

function chain(rows: unknown[]) {
  const node = Promise.resolve(rows) as unknown as Record<string, unknown>;
  for (const key of ['from', 'where', 'orderBy', 'limit']) node[key] = vi.fn(() => node);
  return node;
}

const identityIq = { source: 'identityiq', confidence: 'high', signatures: [] };
const base = { scores: {}, accounts: [], negativeItems: [], inquiries: [], summary: {}, rawText: '' };
const extended = { bureauSummary: { transunion: {}, experian: {}, equifax: {} }, derogatoryAccounts: [] };

async function render(parsed: object) {
  const { clients, creditReports } = await import('@/db/schema');
  const rows = new Map<unknown, unknown[]>([
    [clients, [{ id: 'c1', firstName: 'x', lastName: 'y', email: 'e@x.com', phone: null }]],
    [creditReports, [{ id: 'r1', fileType: 'html', fileUrl: 'k', reportDate: null }]],
  ]);
  dbMock.select.mockImplementation(() => ({ from: (table: unknown) => chain(rows.get(table) ?? []) }));
  parseMock.mockReturnValue(parsed);
  const { GET } = await import('@/app/api/workspace/clients/[id]/audit-report/route');
  return GET(new NextRequest('http://localhost/api/workspace/clients/c1/audit-report'), { params: Promise.resolve({ id: 'c1' }) });
}

describe('audit report: comprehensive path', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1' });
    simpleMock.mockReturnValue('<html>simple</html>');
    comprehensiveMock.mockReturnValue('<html>comprehensive</html>');
    fileMock.mockResolvedValue(Buffer.from('<html></html>'));
  });

  it('renders the comprehensive report for an IdentityIQ parse with its extended sections', async () => {
    const response = await render({ ...base, ...extended, detectedSource: identityIq });
    expect(await response.text()).toBe('<html>comprehensive</html>');
  });

  it('falls back to the simple report when the generic reader parsed the file (no extended sections)', async () => {
    const response = await render({ ...base, detectedSource: { source: 'unknown', confidence: 'low', signatures: [] } });
    expect(comprehensiveMock).not.toHaveBeenCalled();
    expect(await response.text()).toBe('<html>simple</html>');
  });

  it('falls back when a SmartCredit parse has no extended sections', async () => {
    const response = await render({ ...base, detectedSource: { source: 'smartcredit', confidence: 'high', signatures: [] } });
    expect(comprehensiveMock).not.toHaveBeenCalled();
    expect(await response.text()).toBe('<html>simple</html>');
  });

  it('falls back when IdentityIQ was only a low-confidence guess handled by the generic reader', async () => {
    const response = await render({ ...base, ...extended, detectedSource: { ...identityIq, confidence: 'low' } });
    expect(comprehensiveMock).not.toHaveBeenCalled();
    expect(await response.text()).toBe('<html>simple</html>');
  });

  it('falls back when an IdentityIQ parse lacks derogatoryAccounts or bureauSummary', async () => {
    const response = await render({ ...base, bureauSummary: extended.bureauSummary, detectedSource: identityIq });
    expect(comprehensiveMock).not.toHaveBeenCalled();
    expect(await response.text()).toBe('<html>simple</html>');
  });
});
