import * as React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { clients, negativeItems as negativeItemsTable } from '@/db/schema';
import { useDisputeMethodologies } from '../hooks/useDisputeMethodologies';
import { useDisputeWizardOptions } from '../hooks/useDisputeWizardOptions';
import { buildLetterGenerationPayload } from '../services/buildLetterGenerationPayload';
import { StepConfigure } from '../StepConfigure';
import { itemAppearsOnBureau, type AIAnalysisSummary, type NegativeItem } from '../types';
import type { LetterGenerationBuilderInput } from '../types/letter-generation';

// The wizard state, the strategy list, the payload builder, both routes and the letter generator are the real ones.
const contextRef = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../WizardContext', () => ({ useWizardContext: () => contextRef.current }));

const rowsByTable = vi.hoisted(() => new Map<unknown, unknown[]>());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn() }));
const persistMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'admin-1', email: 'admin@example.com', role: 'super_admin' })) }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: vi.fn() }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => (handler: unknown) => handler }));
vi.mock('@/lib/rate-limit', () => ({ sensitiveLimiter: {} }));
vi.mock('@/lib/db-encryption', () => {
  const same = (data: unknown) => data;
  return { DECRYPTION_FAILED: '[decryption-failed]', readableDecryptedValue: (value: string | null | undefined) => value || null, decryptNegativeItemData: same, decryptCreditAccountData: same, decryptClientData: same, decryptDisputeData: same, decryptPersonalInfoDisputeData: same };
});
vi.mock('@/lib/letter-findings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-findings')>()),
  loadLetterFindings: async () => [],
}));
vi.mock('@/lib/high-risk-claim-gate', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/high-risk-claim-gate')>();
  const { deriveTargetRecipient } = await import('@/lib/dispute-policy-decision');
  return {
    ...real,
    decideHighRiskClaims: vi.fn(async ({ recipient, reasonCodes }: { recipient: Parameters<typeof deriveTargetRecipient>[0]; reasonCodes: string[] }) => ({
      kind: 'approved',
      policyDecision: { approved: true, reasonCodes, requiredEvidence: [], claimRisk: 'ordinary', targetRecipient: deriveTargetRecipient(recipient), violations: [] },
      evidencePacketIds: [],
    })),
  };
});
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
vi.mock('@/lib/creditor-address-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/creditor-address-store')>()),
  findCreditorAddress: vi.fn(async () => ({ normalizedName: 'alpha lending', entityType: 'collector', street: '1 Alpha Way', city: 'Buffalo', state: 'NY', zip: '14201' })),
}));

const tradeline = (id: string, itemType = 'collection') => ({
  id, creditor_name: 'Alpha Lending', original_creditor: null, item_type: itemType, amount: 45000,
  date_reported: null, bureau: null, bureaus: ['transunion'], on_transunion: true, on_experian: false, on_equifax: false,
  risk_severity: 'medium', recommended_action: null, disposition: 'disputable',
}) as unknown as NegativeItem;

const addressPosts: Array<Record<string, unknown>> = [];

type Wizard = ReturnType<typeof useDisputeMethodologies> & ReturnType<typeof useDisputeWizardOptions>;
let wizard: Wizard;

function publish(state: Wizard, context: object) {
  wizard = state;
  contextRef.current = { ...state, ...context };
}

function Harness({ items, selectedItems }: { items: NegativeItem[]; selectedItems: string[] }) {
  const options = useDisputeWizardOptions();
  const methods = useDisputeMethodologies({
    selectedItems,
    negativeItems: items,
    disputeRound: options.disputeRound,
    targetRecipient: options.targetRecipient,
    setTargetRecipient: options.setTargetRecipient,
  });
  const { fetchMethodologies } = methods;
  React.useEffect(() => { void fetchMethodologies(); }, [fetchMethodologies]);
  publish({ ...options, ...methods }, {
    negativeItems: items, selectedItems, selectedPersonalItems: [], selectedInquiryItems: [],
    selectedClient: { id: 'client-1' }, generationMethod: 'template', setGenerationMethod: vi.fn(),
    handleToggleBureau: vi.fn(), evidenceDocuments: [], selectedEvidenceIds: [], setSelectedEvidenceIds: vi.fn(),
    loadingEvidence: false, setShowEvidenceUploadModal: vi.fn(), highRiskClaims: [], requestingConfirmationKey: null,
    requestClientConfirmation: vi.fn(), refreshClientConfirmation: vi.fn(), creditReports: [], selectedReportId: null,
    setSelectedReportId: vi.fn(), discrepancySummary: null, loadingDiscrepancies: false,
    renderValidationMessages: () => null, getInstructionText: () => '',
  });
  return <StepConfigure />;
}

async function open(items = [tradeline('n-1')], selectedItems = ['n-1']) {
  render(<Harness items={items} selectedItems={selectedItems} />);
  await screen.findByText('Factual Dispute');
}

const OTHER_STRATEGIES = ['Debt Validation (FDCPA)', 'Goodwill Request', 'Pay for Delete Proposal', 'Cease and Desist', 'Courtesy Direct Dispute'];
const BUREAU_ROW = 'Round 1 - Bureau Dispute';
const COMPANY_ROW = 'Letter to a Creditor or Collector';
const click = (text: string) => act(async () => { fireEvent.click(screen.getByText(text, { selector: 'p' })); });
const shown = (names: string[]) => names.filter(name => screen.queryByText(name, { selector: 'p' }));
const dateField = () => screen.queryByLabelText('Collection notice date (optional)');

function payload(overrides: Partial<LetterGenerationBuilderInput> = {}, items = [tradeline('n-1')], selectedItems = ['n-1']) {
  return buildLetterGenerationPayload({
    selectedClientId: 'client-1', negativeItems: items, selectedItems, personalInfoItems: [], selectedPersonalItems: [],
    inquiryItems: [], selectedInquiryItems: [], generationMethod: 'template', selectedReasonCodes: [], effectiveAnalyses: [],
    effectiveSummary: null, selectedMethodology: wizard.selectedMethodology, strategies: wizard.methodologies,
    selectedBureaus: ['transunion'], targetRecipient: wizard.targetRecipient, selectedDisputeType: 'standard',
    disputeRound: wizard.disputeRound, customReason: '', combineItemsPerBureau: false, selectedEvidenceIds: [],
    requestManualReview: false, getInstructionText: () => '', hasItemInstruction: () => false,
    getItemReasonCode: () => 'verification_required', itemAppearsOnBureau, dunningNoticeDate: wizard.dunningNoticeDate,
    ...overrides,
  });
}

const post = (body: unknown, path = 'generate-letter') => new NextRequest(`http://localhost/api/workspace/disputes${path ? `/${path}` : ''}`, { method: 'POST', body: JSON.stringify(body) });

async function letterFor(body: unknown) {
  const { POST } = await import('@/app/api/workspace/disputes/generate-letter/route');
  const response = await POST(post(body));
  const data = await response.json();
  return { status: response.status, data, letter: String(data.letter_content ?? data.letter ?? '') };
}

beforeEach(() => {
  vi.clearAllMocks();
  addressPosts.length = 0;
  rowsByTable.clear();
  rowsByTable.set(clients, [{ id: 'client-1', userId: null, firstName: 'Jane', lastName: 'Client' }]);
  rowsByTable.set(negativeItemsTable, [{ id: 'n-1', clientId: 'client-1', creditAccountId: null, creditorName: 'Alpha Lending', originalCreditor: null, itemType: 'collection', amount: 45000, onTransunion: true, onExperian: false, onEquifax: false, disposition: 'disputable' }]);
  dbMock.select.mockImplementation(() => ({ from: (table: unknown) => queryChain(rowsByTable.get(table) ?? []) }));
  dbMock.update.mockImplementation(() => queryChain(undefined));
  dbMock.insert.mockImplementation(() => queryChain(undefined));
  persistMock.mockResolvedValue({ disputeId: 'dispute-9', revision: 1, serviceEngagementId: null });
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/workspace/creditor-addresses') {
      if (init?.method !== 'POST') return Response.json({ addresses: [] });
      const address = JSON.parse(String(init.body)) as Record<string, unknown>;
      addressPosts.push(address);
      return Response.json({ address });
    }
    const { GET } = await import('@/app/api/workspace/disputes/methodologies/route');
    return GET(new Request(`http://localhost${url.replace('/generate-letter', '/methodologies')}`));
  }) as typeof fetch;
});

describe('the recipient decides the strategies', () => {
  it('offers only bureau strategies to the bureau, and never recommends another', async () => {
    await open();

    expect(shown(OTHER_STRATEGIES)).toEqual([]);
    expect(shown(['Factual Dispute', 'Metro 2 Compliance'])).toHaveLength(2);
    expect(wizard.selectedMethodology).toBe('factual');
    expect(wizard.recommendedMethodology).toBe('factual');
    expect(dateField()).toBeNull();
    expect(payload().requests[0].body).toMatchObject({ targetRecipient: 'bureau', methodology: 'factual', round: 1 });
  });

  it('offers every creditor and collector strategy, and makes a collection a validation request', async () => {
    await open();
    await click(COMPANY_ROW);

    expect(shown(OTHER_STRATEGIES)).toEqual(OTHER_STRATEGIES);
    expect(shown(['Factual Dispute', 'Metro 2 Compliance', '611 Method of Verification', 'Consumer Law Dispute'])).toEqual([]);
    expect(wizard.selectedMethodology).toBe('debt_validation');
    expect(wizard.recommendedMethodology).toBe('debt_validation');
    expect(wizard.targetRecipient).toBe('collector');
    const advisory = screen.getByTestId('direct-dispute-advisory');
    expect(advisory).not.toHaveTextContent(/courtesy/i);
    expect(advisory).toHaveTextContent('1692g');
    expect(dateField()).not.toBeNull();
  });

  it.each([
    ['Goodwill Request', 'goodwill', 'creditor'],
    ['Pay for Delete Proposal', 'pay_for_delete', 'collector'],
    ['Cease and Desist', 'cease_desist', 'collector'],
    ['Courtesy Direct Dispute', 'direct_dispute', 'collector'],
    ['Debt Validation (FDCPA)', 'debt_validation', 'collector'],
  ])('%s sends %s to the %s', async (name, methodology, targetRecipient) => {
    await open();
    await click(COMPANY_ROW);
    await click(name);

    expect(payload().requests[0].body).toMatchObject({ methodology, targetRecipient, round: 1 });
    const advisory = screen.getByTestId('direct-dispute-advisory');
    expect(advisory.textContent?.includes('Regulation V')).toBe(methodology === 'direct_dispute');
  });

  it('sends a courtesy direct dispute on an account that is not a collection to the creditor', async () => {
    await open([tradeline('n-1', 'late_payment')]);
    await click(COMPANY_ROW);

    expect(wizard.selectedMethodology).toBe('direct_dispute');
    expect(wizard.targetRecipient).toBe('creditor');
  });

  it('never keeps a strategy that stopped fitting when switching back and forth', async () => {
    await open();
    await click(COMPANY_ROW);
    await click(BUREAU_ROW);
    expect(wizard.targetRecipient).toBe('bureau');
    expect(wizard.selectedMethodology).toBe('factual');
    expect(dateField()).toBeNull();

    await click(COMPANY_ROW);
    await click('Goodwill Request');
    await click('Round 2 - Method of Verification');
    expect(wizard.selectedMethodology).toBe('method_of_verification');
    await click(BUREAU_ROW);
    expect(wizard.selectedMethodology).toBe('factual');
  });

  it('replaces a restored draft strategy that does not fit its recipient', async () => {
    await open();
    await act(async () => { wizard.setTargetRecipient('bureau'); wizard.setSelectedMethodology('debt_validation'); });
    expect(wizard.selectedMethodology).toBe('factual');

    await act(async () => { wizard.setTargetRecipient('collector'); wizard.setSelectedMethodology('factual'); });
    expect(wizard.selectedMethodology).toBe('debt_validation');
  });

  it('ignores an AI recommendation that does not fit the recipient', async () => {
    await open();
    await click(COMPANY_ROW);
    await click('Goodwill Request');
    await act(async () => { wizard.applyRecommendedMethodology('factual'); });
    expect(wizard.selectedMethodology).toBe('goodwill');

    const summary = { recommendedMethodology: 'debt_validation', allReasonCodes: [] } as unknown as AIAnalysisSummary;
    expect(payload({ generationMethod: 'ai', effectiveSummary: summary }).methodologyToUse).toBe('goodwill');

    await click(BUREAU_ROW);
    for (const recommendedMethodology of ['debt_validation', 'method_of_verification']) {
      const stale = { ...summary, recommendedMethodology };
      expect(payload({ generationMethod: 'ai', effectiveSummary: stale }).methodologyToUse).toBe('factual');
    }
    const fitting = { ...summary, recommendedMethodology: 'metro2_compliance' };
    expect(payload({ generationMethod: 'ai', effectiveSummary: fitting }).methodologyToUse).toBe('metro2_compliance');
  });

  it('saves an inline address as a collector for a collector letter', async () => {
    await open();
    await click(COMPANY_ROW);
    fireEvent.click(screen.getByText('Add address inline'));
    fireEvent.change(screen.getByLabelText('Inline recipient name'), { target: { value: 'Alpha Lending' } });
    fireEvent.submit(screen.getByLabelText('Inline recipient name').closest('form')!);

    await waitFor(() => expect(addressPosts).toHaveLength(1));
    expect(addressPosts[0]).toMatchObject({ normalizedName: 'Alpha Lending', entityType: 'collector' });
    expect(await screen.findByText(/Alpha Lending —/)).toBeInTheDocument();
  });

  it('shows the notice date for one debt and hides it for two', async () => {
    await open([tradeline('n-1'), tradeline('n-2')], ['n-1', 'n-2']);
    await click(COMPANY_ROW);

    expect(wizard.selectedMethodology).toBe('debt_validation');
    expect(dateField()).toBeNull();
  });
});

describe('the letter made from the wizard payload', () => {
  it('is a validation request to the collector at its saved address', async () => {
    await open();
    await click(COMPANY_ROW);
    fireEvent.change(dateField()!, { target: { value: '2026-09-01' } });

    const [request] = payload().requests;
    const { status, letter } = await letterFor(request.body);

    expect(status).toBe(200);
    expect(letter).toContain('Alpha Lending\n1 Alpha Way\nBuffalo, NY 14201');
    expect(letter).toContain('Re: Request for Debt Validation - FDCPA 15 U.S.C. § 1692g');
    expect(letter).not.toContain('P.O. Box 2000');
    expect(letter).not.toMatch(/FCRA\s+(Section\s+)?6(11|23)/i);
    expect(letter).not.toMatch(/30[\s-]*day|2026-09-01|September 1/i);
    expect(persistMock.mock.calls[0][0].dunningNoticeDate).toEqual(new Date('2026-09-01T00:00:00.000Z'));
    if (process.env.PRINT_LETTER) process.stdout.write(`\n${letter}\n`);
  });

  it('is an ordinary bureau letter for the default round 1 bureau dispute', async () => {
    await open();

    const { status, letter } = await letterFor(payload().requests[0].body);

    expect(status).toBe(200);
    expect(letter).toContain('TransUnion');
    expect(letter).not.toContain('1692g');
  });
});

describe('a creditor or collector strategy sent to a bureau is refused', () => {
  const body = { clientId: 'client-1', bureau: 'transunion', reasonCodes: ['verification_required'], disputeReason: 'x', disputeItems: [{ id: 'n-1', kind: 'inquiry', creditorName: 'Alpha Lending', itemType: 'collection' }] };

  it.each(['debt_validation', 'goodwill', 'pay_for_delete', 'cease_desist', 'direct_dispute'])('%s', async (methodology) => {
    const generated = await letterFor({ ...body, methodology, targetRecipient: 'bureau' });
    const { POST } = await import('@/app/api/workspace/disputes/route');
    const created = await POST(post({ ...body, methodology, targetRecipient: 'bureau' }, ''));

    for (const [status, data] of [[generated.status, generated.data], [created.status, await created.json()]] as const) {
      expect(status).toBe(400);
      expect(data.error).toContain('cannot be sent to a credit bureau');
    }
    expect(persistMock).not.toHaveBeenCalled();
  });
});
