/** Issue #95: a letter supplied to POST /api/workspace/disputes is checked like a saved one. All data is invented. */
vi.mock('@/lib/disputes/bureau-letter-facts', () => import('@/__tests__/fixtures/bureau-letter-no-history'));
vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { decrypt, isCiphertextValue } from '@/lib/encryption';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
const txMock = vi.hoisted(() => ({ insert: vi.fn(), select: vi.fn(), update: vi.fn() }));

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'staff-1', email: 's@example.com' })) }));
vi.mock('@/lib/parser-review-gate', () => ({ requireLatestApprovedReportForClient: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/ai-letter-generator', () => ({ generateUniqueDisputeLetter: vi.fn() }));
vi.mock('@/lib/letter-generation-library', () => ({ selectLibraryForGeneration: vi.fn() }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => (handler: unknown) => handler }));
vi.mock('@/lib/rate-limit', () => ({ sensitiveLimiter: {} }));
vi.mock('@/lib/disputes/effective-account-number', () => ({ loadEffectiveAccountNumbers: async () => new Map(), loadEffectiveAccountNumber: async () => null }));

const inserted: Record<string, unknown>[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  inserted.length = 0;
  dbMock.select.mockReset()
    .mockReturnValueOnce(queryChain([{ id: 'client-1' }]))
    .mockReturnValueOnce(queryChain([]))
    .mockReturnValueOnce(queryChain([{ id: 'dispute-1', reasonCodes: null, policyDecision: null, createdAt: new Date() }]));
  dbMock.transaction.mockImplementation(async (run: (tx: typeof txMock) => Promise<unknown>) => run(txMock));
  dbMock.update.mockReturnValue({ set: () => ({ where: async () => undefined }) });
  txMock.insert.mockReturnValue({ values: async (values: Record<string, unknown>) => { inserted.push(values); } });
});

async function post(letterContent: string, extra: Record<string, unknown> = {}) {
  const { POST } = await import('@/app/api/workspace/disputes/route');
  return POST(new NextRequest('http://localhost/api/workspace/disputes', {
    method: 'POST',
    body: JSON.stringify({ clientId: 'client-1', bureau: 'experian', disputeReason: 'verification_required', reasonCodes: ['verification_required'], letterContent, ...extra }),
  }));
}

describe('POST /api/workspace/disputes with a supplied letter', () => {
  it('refuses a blocked letter with the findings and stores nothing', async () => {
    const response = await post('My client disputes this account.');

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: 'Letter blocked', findings: [{ code: 'company_voice', severity: 'block' }] });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('asks for acknowledgement of a warning', async () => {
    const response = await post('I will consider legal action.');

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'needs_acknowledgement', findings: [{ code: 'threat_language' }] });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('stores an acknowledged warning on the first revision', async () => {
    const response = await post('I will consider legal action.', { acknowledgeWarnings: true });

    expect(response.status).toBe(201);
    expect(inserted[1]).toMatchObject({ source: 'manual', warningsAcknowledged: true, acknowledgedBy: 'staff-1' });
    expect(isCiphertextValue(inserted[1].lintFindings)).toBe(true);
    expect(String(inserted[1].lintFindings)).not.toContain('threat_language');
    expect(decrypt(String(inserted[1].lintFindings))).toContain('threat_language');
  });

  it('stores a clean letter', async () => {
    const response = await post('Please verify this account.');

    expect(response.status).toBe(201);
    expect(inserted[1]).toMatchObject({ source: 'manual', warningsAcknowledged: false, acknowledgedBy: null });
  });
});
