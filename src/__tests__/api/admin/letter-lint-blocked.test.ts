import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { clients, itemCorrections, negativeItems } from '@/db/schema';

// The database answers by table, so these tests do not depend on each route's query order.
const rowsByTable = vi.hoisted(() => new Map<unknown, unknown[]>());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn() }));
const getLLMConfigMock = vi.hoisted(() => vi.fn());
const generateLetterDraftMock = vi.hoisted(() => vi.fn());
const persistGeneratedDisputeDraftMock = vi.hoisted(() => vi.fn());
const recordSensitiveReadMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'admin-1', email: 'admin@example.com', role: 'super_admin' })) }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: recordSensitiveReadMock }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => (handler: unknown) => handler }));
vi.mock('@/lib/rate-limit', () => ({ sensitiveLimiter: {} }));
vi.mock('@/lib/db-encryption', () => {
  const same = (data: unknown) => data;
  return { DECRYPTION_FAILED: '[decryption-failed]', readableDecryptedValue: (value: string | null | undefined) => (typeof value === 'string' && value.trim() && value.trim() !== '[decryption-failed]' ? value : null), decryptNegativeItemData: same, decryptCreditAccountData: same, decryptClientData: same, decryptDisputeData: same, decryptPersonalInfoDisputeData: same };
});
vi.mock('@/lib/letter-findings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-findings')>()),
  loadLetterFindings: async () => [],
}));
vi.mock('@/lib/high-risk-claim-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/high-risk-claim-gate')>()),
  decideHighRiskClaims: vi.fn(async () => ({
    kind: 'approved',
    policyDecision: { approved: true, reasonCodes: ['verification_required'], requiredEvidence: [], claimRisk: 'ordinary', targetRecipient: 'bureau', violations: [] },
    evidencePacketIds: [],
  })),
}));
vi.mock('@/lib/parser-review-gate', () => ({ requireLatestApprovedReportForClient: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/letter-consumer-identity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-consumer-identity')>()),
  tryLoadLetterConsumerIdentity: vi.fn(async () => ({ ok: true, identity: { fullName: 'Jane Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207' } })),
}));
vi.mock('@/lib/letter-generation-library', () => ({ selectLibraryForGeneration: vi.fn(async () => ({ chosen: null, score: 0, rationale: [], runnersUp: [] })) }));
// The provider is faked; the real generator, linter and fallback run.
vi.mock('@/lib/settings-service', () => ({ getLLMConfig: getLLMConfigMock }));
vi.mock('@/lib/letter-rendering/provider-adapter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-rendering/provider-adapter')>()),
  generateLetterDraft: generateLetterDraftMock,
}));
vi.mock('@/lib/dispute-draft-generator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dispute-draft-generator')>()),
  persistGeneratedDisputeDraft: persistGeneratedDisputeDraftMock,
}));


const url = 'http://localhost/api/workspace/disputes/generate-letter';
const row = (creditorName: string) => ({
  id: 'item-1', clientId: 'client-1', creditReportId: 'r1', creditAccountId: null, creditorName, originalCreditor: null,
  itemType: 'late_payment', amount: 0, dateReported: null, riskSeverity: 'low', disposition: 'disputable', bureau: 'experian',
});
const request = () => new NextRequest(url, {
  method: 'POST',
  body: JSON.stringify({ clientId: 'client-1', bureau: 'experian', negativeItemId: 'item-1', reasonCodes: ['verification_required'], generationMethod: 'ai' }),
});

beforeEach(() => {
  vi.clearAllMocks();
  getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: 'key', maxTokens: 1000 });
  dbMock.select.mockImplementation(() => ({ from: (table: unknown) => queryChain(rowsByTable.get(table) ?? []) }));
  dbMock.update.mockImplementation(() => queryChain(undefined));
  dbMock.insert.mockImplementation(() => queryChain(undefined));
  persistGeneratedDisputeDraftMock.mockResolvedValue({ disputeId: 'dispute-9', revision: 1 });
});

describe('POST /api/workspace/disputes/generate-letter when linting blocks the letter', () => {
  function arrange(creditorName: string) {
    rowsByTable.clear();
    rowsByTable.set(clients, [{ id: 'client-1', userId: null, firstName: 'Jane', lastName: 'Client' }]);
    rowsByTable.set(negativeItems, [row(creditorName)]);
    rowsByTable.set(itemCorrections, []);
  }

  it('answers 422 LETTER_LINT_BLOCKED and persists nothing when the AI letter and the fallback both fail lint', async () => {
    // The AI draft claims the account was never late (no approved reason), and the creditor name makes the template
    // itself say "not mine", so the deterministic fallback is blocked too.
    arrange('Not Mine');
    generateLetterDraftMock.mockResolvedValue('I was never late on this account.');
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    const response = await POST(request());

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({ code: 'LETTER_LINT_BLOCKED', error: expect.stringContaining('denies owning') });
    expect(generateLetterDraftMock).toHaveBeenCalledTimes(2);
    expect(persistGeneratedDisputeDraftMock).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('still persists a template fallback when only the AI letter is blocked', async () => {
    arrange('Midland Funding');
    generateLetterDraftMock.mockResolvedValue('I was never late on this account.');
    const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');

    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(persistGeneratedDisputeDraftMock).toHaveBeenCalledTimes(1);
    await expect(response.json()).resolves.toMatchObject({ generation_source: 'template_fallback' });
  });
});
