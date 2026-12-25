import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { renderHook } from '@testing-library/react';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { useDisputeWizardOptions } from '@/components/workspace/dispute-wizard/hooks/useDisputeWizardOptions';
import { buildLetterGenerationPayload } from '@/components/workspace/dispute-wizard/services/buildLetterGenerationPayload';
import type { LetterGenerationBuilderInput } from '@/components/workspace/dispute-wizard/types/letter-generation';
import { clients } from '@/db/schema';

// Template mode (issue #88): the real letter generator runs, with only the provider faked.
// The database answers by table, so these tests do not depend on the route's query order.
const decryptDisputeMock = vi.hoisted(() => vi.fn((data: unknown) => data));
const rowsByTable = vi.hoisted(() => new Map<unknown, unknown[]>());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn() }));
const persistMock = vi.hoisted(() => vi.fn());
const generateLetterDraftMock = vi.hoisted(() => vi.fn());
const getLLMConfigMock = vi.hoisted(() => vi.fn());
const recordSensitiveReadMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'admin-1', email: 'admin@example.com', role: 'super_admin' })) }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: recordSensitiveReadMock }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => (handler: unknown) => handler }));
vi.mock('@/lib/rate-limit', () => ({ sensitiveLimiter: {} }));
vi.mock('@/lib/db-encryption', () => {
  const same = (data: unknown) => data;
  return { DECRYPTION_FAILED: '[decryption-failed]', readableDecryptedValue: (value: string | null | undefined) => (typeof value === 'string' && value.trim() && value.trim() !== '[decryption-failed]' ? value : null), decryptNegativeItemData: same, decryptCreditAccountData: same, decryptClientData: same, decryptDisputeData: decryptDisputeMock, decryptPersonalInfoDisputeData: same };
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
vi.mock('@/lib/dispute-draft-generator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dispute-draft-generator')>()),
  persistGeneratedDisputeDraft: persistMock,
}));
vi.mock('@/lib/settings-service', () => ({ getLLMConfig: getLLMConfigMock }));
vi.mock('@/lib/letter-rendering/provider-adapter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-rendering/provider-adapter')>()),
  generateLetterDraft: generateLetterDraftMock,
}));

const BASE = { clientId: 'client-1', bureau: 'experian', reasonCodes: ['verification_required'], targetRecipient: 'bureau', methodology: 'factual' };
const entry = (id: string, creditorName: string) => ({ id, kind: 'inquiry', creditorName, itemType: 'inquiry' });
const single = { ...BASE, disputeItems: [entry('i-1', 'Alpha Lending')] };
const combined = { ...BASE, combineItems: true, disputeItems: [entry('i-1', 'Alpha Lending'), entry('i-2', 'Beta Bank')] };

async function generate(body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
  const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/generate-letter', { method: 'POST', body: JSON.stringify(body) }));
  return { status: response.status, json: await response.json() };
}

beforeEach(() => {
  vi.clearAllMocks();
  rowsByTable.clear();
  rowsByTable.set(clients, [{ id: 'client-1', userId: null, firstName: 'Jane', lastName: 'Client' }]);
  dbMock.select.mockImplementation(() => ({ from: (table: unknown) => queryChain(rowsByTable.get(table) ?? []) }));
  dbMock.update.mockImplementation(() => queryChain(undefined));
  dbMock.insert.mockImplementation(() => queryChain(undefined));
  persistMock.mockResolvedValue({ disputeId: 'dispute-9', revision: 1, serviceEngagementId: null });
  getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: 'test-key', maxTokens: 1000 });
  generateLetterDraftMock.mockRejectedValue(new Error('no provider in tests'));
});

describe('POST generate-letter in template mode', () => {
  it.each([['single', single], ['combined', combined]])('never calls the provider for a %s letter', async (_name, body) => {
    const { status, json } = await generate({ ...body, generationMethod: 'template' });

    expect(status).toBe(200);
    expect(json).toMatchObject({ generation_source: 'template', generation_failure_reason: null });
    expect(json.letter_content).toContain('Alpha Lending');
    expect(generateLetterDraftMock).not.toHaveBeenCalled();
    expect(persistMock.mock.calls[0][0]).toMatchObject({ generatedByAi: false });
  });

  it.each([['single', single], ['combined', combined]])('still calls the provider for a %s letter in AI mode', async (_name, body) => {
    await generate({ ...body, generationMethod: 'ai' });
    expect(generateLetterDraftMock).toHaveBeenCalled();
  });

  it('refuses a generation method it does not know', async () => {
    expect((await generate({ ...single, generationMethod: 'magic' })).status).toBe(400);
    expect(generateLetterDraftMock).not.toHaveBeenCalled();
  });

  it('puts each item instruction under its own account in a combined letter', async () => {
    const { json } = await generate({
      ...combined, generationMethod: 'template',
      perItemInstructions: { 'i-1': 'The date shown for this lookup looks wrong.', 'i-2': 'Please check the name on this lookup.', 'i-9': 'Not in this letter.' },
    });
    const letter: string = json.letter_content;
    const second = letter.lastIndexOf('Inquiry: ');

    expect(letter.indexOf('The date shown for this lookup looks wrong.')).toBeGreaterThan(letter.indexOf('Alpha Lending'));
    expect(letter.indexOf('The date shown for this lookup looks wrong.')).toBeLessThan(second);
    expect(letter.indexOf('Please check the name on this lookup.')).toBeGreaterThan(second);
    expect(letter).not.toContain('Not in this letter.');
    expect(generateLetterDraftMock).not.toHaveBeenCalled();
  });

  it('refuses item instructions that are not text', async () => {
    expect((await generate({ ...combined, generationMethod: 'template', perItemInstructions: { 'i-1': 5 } })).status).toBe(400);
  });
});

describe('POST generate-letter with no generation method', () => {
  it.each([['single', single], ['combined', combined]])('writes a %s letter from the template without reading the AI settings', async (_name, body) => {
    const { status, json } = await generate(body);

    expect(status).toBe(200);
    expect(json).toMatchObject({ generation_source: 'template' });
    expect(json.warnings.join(' ')).not.toMatch(/instead of AI/);
    expect(getLLMConfigMock).not.toHaveBeenCalled();
    expect(generateLetterDraftMock).not.toHaveBeenCalled();
    expect(persistMock.mock.calls[0][0]).toMatchObject({ generatedByAi: false });
  });

  it.each([false, true])('writes the wizard\'s untouched request from the template (combined: %s)', async (combineItemsPerBureau) => {
    const options = renderHook(() => useDisputeWizardOptions()).result.current;
    const inquiry = (id: string, creditorName: string) => ({ id, creditor_name: creditorName, bureau: 'experian', inquiry_date: null, inquiry_type: 'hard', is_past_fcra_limit: false, days_since_inquiry: 10 });
    const { requests } = buildLetterGenerationPayload({
      selectedClientId: 'client-1', negativeItems: [], selectedItems: [], personalInfoItems: [], selectedPersonalItems: [],
      inquiryItems: [inquiry('i-1', 'Alpha Lending'), inquiry('i-2', 'Beta Bank')], selectedInquiryItems: ['i-1', 'i-2'],
      generationMethod: options.generationMethod, effectiveAnalyses: [], effectiveSummary: null, selectedMethodology: 'factual',
      selectedBureaus: ['experian'], targetRecipient: options.targetRecipient, disputeRound: options.disputeRound, customReason: '',
      combineItemsPerBureau, selectedEvidenceIds: [], getItemReasonCode: () => null, getInstructionText: () => '',
      hasItemInstruction: () => false, itemAppearsOnBureau: () => true,
    } as unknown as LetterGenerationBuilderInput);

    for (const request of requests) {
      const { status, json } = await generate(request.body as unknown as Record<string, unknown>);
      expect(status).toBe(200);
      expect(json.generation_source).toBe('template');
      expect(json.letter_content).toContain(request.items[0].creditorName);
    }
    expect(getLLMConfigMock).not.toHaveBeenCalled();
    expect(generateLetterDraftMock).not.toHaveBeenCalled();
  });

  it('writes the same bureau letter whatever strategy is chosen', async () => {
    const first = await generate({ ...single, methodology: 'factual' });
    const second = await generate({ ...single, methodology: 'metro2_compliance' });

    expect(second.json.letter_content).toBe(first.json.letter_content);
  });
});

describe('POST generate-letter reason codes', () => {
  it('returns 400 when a request has only unknown codes', async () => {
    const { status, json } = await generate({ ...single, reasonCodes: ['made_up', 'please print this'] });
    expect(status).toBe(400);
    expect(json.code).toBe('INVALID_VALUE');
    expect(persistMock).not.toHaveBeenCalled();
    expect(generateLetterDraftMock).not.toHaveBeenCalled();
  });

  it('drops an unknown code and keeps the known one', async () => {
    const { json } = await generate({ ...single, generationMethod: 'template', reasonCodes: ['verification_required', 'please print this'] });
    expect(json.letter_content).not.toContain('please print this');
    expect(json.reason_codes).toEqual(['verification_required']);
  });
});
