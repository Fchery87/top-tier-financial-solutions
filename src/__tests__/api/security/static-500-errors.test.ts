import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { adminUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const analyzeCreditReportMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/credit-analysis', () => ({ analyzeCreditReport: analyzeCreditReportMock }));
// The parse route looks the report up before parsing; an unknown report skips the duplicate check.
vi.mock('@/db/client', () => ({ db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) } }));

const ROUTES_THAT_RETURN_500_JSON = [
  'portal/documents/upload/route.ts',
  'workspace/disputes/generate-letter/route.ts',
  'workspace/disputes/route.ts',
  'workspace/disputes/[id]/route.ts',
  'workspace/clients/[id]/compare-reports/route.ts',
  'workspace/credit-reports/[id]/parse/route.ts',
  'workspace/credit-reports/[id]/route.ts',
  'workspace/results/route.ts',
  'workspace/settings/llm/test/route.ts',
];

describe('500 responses never echo error.message', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  it.each(ROUTES_THAT_RETURN_500_JSON)('%s builds its JSON error from static text', (route) => {
    const source = readFileSync(join(process.cwd(), 'src/app/api', route), 'utf8');
    expect(source).not.toMatch(/error instanceof Error \? error\.message/);
    expect(source).not.toMatch(/const message = error instanceof Error/);
  });

  it('parse route returns a static message when analysis throws', async () => {
    analyzeCreditReportMock.mockRejectedValue(new Error('relation "credit_reports" ssn=123-45-6789 failed'));
    const { POST } = await import('@/app/api/workspace/credit-reports/[id]/parse/route');

    const response = await POST(new Request('http://localhost/x', { method: 'POST' }) as never, { params: Promise.resolve({ id: 'r1' }) });

    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain('123-45-6789');
    expect(JSON.parse(text)).toEqual({ error: 'Failed to parse credit report' });
  });
});
