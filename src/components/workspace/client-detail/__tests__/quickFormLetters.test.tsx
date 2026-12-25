import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { clients, disputes, negativeItems as negativeItemsTable } from '@/db/schema';

// The form, its request body, the route and the letter generator are the real ones.
const rowsByTable = vi.hoisted(() => new Map<unknown, unknown[]>());
const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn() }));
const persistMock = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn(), warning: vi.fn() } }));
vi.mock('../HeldFindingsPanel', () => ({ HeldFindingsPanel: () => null }));
vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/settings-service', () => ({ getLLMConfig: vi.fn(async () => ({ provider: 'custom', model: 'm', apiKey: '', maxTokens: 1000 })) }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'admin-1', email: 'admin@example.com' })) }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: vi.fn() }));
vi.mock('@/lib/rate-limit-middleware', () => ({ rateLimited: () => (handler: unknown) => handler }));
vi.mock('@/lib/rate-limit', () => ({ sensitiveLimiter: {} }));
vi.mock('@/lib/db-encryption', async (importOriginal) => {
  const same = (data: unknown) => data;
  return {
    ...(await importOriginal<typeof import('@/lib/db-encryption')>()),
    DECRYPTION_FAILED: '[decryption-failed]',
    readableCreditorName: (value: string) => value || null,
    readableDecryptedValue: (value: string | null | undefined) => value || null,
    decryptNegativeItemData: same,
    decryptCreditAccountData: same,
    decryptClientData: same,
    decryptDisputeData: same,
    decryptPersonalInfoDisputeData: same,
  };
});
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
  tryLoadLetterConsumerIdentity: vi.fn(async () => ({ ok: true, identity: { fullName: 'Jane Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207', dateOfBirth: '1990-04-05', ssnLast4: '6789' } })),
}));
vi.mock('@/lib/letter-generation-library', () => ({ selectLibraryForGeneration: vi.fn(async () => ({ chosen: null, score: 0, rationale: [], runnersUp: [] })) }));
vi.mock('@/lib/disputes/effective-account-number', () => ({ loadEffectiveAccountNumbers: async () => new Map(), loadEffectiveAccountNumber: async () => null }));
vi.mock('@/lib/dispute-draft-generator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dispute-draft-generator')>()),
  persistGeneratedDisputeDraft: persistMock,
}));
vi.mock('@/lib/disputes/create-and-submit', () => ({ createDisputeDraft: persistMock, disputeRefusalResponse: () => null, submitDispute: vi.fn() }));
vi.mock('@/lib/creditor-address-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/creditor-address-store')>()),
  findCreditorAddress: vi.fn(async (name: string) => (name === 'Beta Bank' ? { normalizedName: 'beta bank', street: '2 Beta Road', city: 'Dallas', state: 'TX', zip: '75201' } : null)),
}));

import { getLLMConfig } from '@/lib/settings-service';
import { DisputesTab } from '../DisputesTab';
import type { Dispute, NegativeItem } from '../types';

const item = { id: 'n-1', creditor_name: 'Beta Bank', item_type: 'late_payment', risk_severity: 'high', bureau: 'transunion' } as NegativeItem;
let created: { status: number; error?: string } | null;

beforeEach(() => {
  vi.clearAllMocks();
  created = null;
  rowsByTable.clear();
  rowsByTable.set(clients, [{ id: 'client-1', userId: null, firstName: 'Jane', lastName: 'Client' }]);
  rowsByTable.set(negativeItemsTable, [{ id: 'n-1', clientId: 'client-1', creditAccountId: null, creditorName: 'Beta Bank', originalCreditor: null, itemType: 'late_payment', amount: 45000, onTransunion: true, disposition: 'disputable' }]);
  rowsByTable.set(disputes, [{ id: 'dispute-9', policyDecision: null }]);
  dbMock.select.mockImplementation(() => ({ from: (table: unknown) => queryChain(rowsByTable.get(table) ?? []) }));
  dbMock.update.mockImplementation(() => queryChain(undefined));
  persistMock.mockResolvedValue({ disputeId: 'dispute-9', revision: 1 });
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const { POST } = await import('@/app/api/workspace/disputes/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes', { method: 'POST', body: init.body as string }));
    created = { status: response.status, error: (await response.clone().json()).error };
    return response;
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function openForm(negativeItem = item, rows: Dispute[] = []) {
  render(<DisputesTab clientId="client-1" negativeItems={[negativeItem]} disputes={rows} />);
  fireEvent.click(screen.getByRole('button', { name: 'Dispute' }));
}
const chooseType = (value: string) => fireEvent.change(screen.getByLabelText('Dispute Type'), { target: { value } });
const reasonBox = () => screen.getByLabelText('Dispute Reason') as HTMLTextAreaElement;

async function submit(reasonCode: string | null = 'wrong_balance') {
  if (reasonCode) fireEvent.change(screen.getByLabelText('Reason Code'), { target: { value: reasonCode } });
  fireEvent.click(screen.getByRole('button', { name: 'Create Dispute' }));
  await waitFor(() => expect(created).not.toBeNull(), { timeout: 30000 });
  const letter = String(persistMock.mock.calls[0]?.[0].letterContent ?? '');
  if (process.env.PRINT_LETTER) process.stdout.write(`\n--- ${(screen.queryByLabelText('Dispute Type') as HTMLSelectElement | null)?.value ?? ''}\n${letter}\n`);
  return letter;
}

describe('quick form letters', { timeout: 40000 }, () => {
  it('writes a standard dispute to the bureau', async () => {
    openForm();
    const letter = await submit();

    expect(created).toMatchObject({ status: 201 });
    expect(letter).toContain('TransUnion');
    expect(letter).toContain('P.O. Box');
    expect(letter).toMatch(/Re: .*Dispute/);
    expect(letter).toContain('SSN (last 4): XXX-XX-6789');
    expect(letter).toContain('Date of Birth: ');
    expect(letter).toContain('Enclosures:');
    expect(letter).not.toContain('Dispute Round');
  });

  it('writes a courtesy request to the creditor', async () => {
    openForm();
    chooseType('direct_creditor');
    const letter = await submit();

    expect(letter).toContain('Beta Bank\n2 Beta Road\nDallas, TX 75201');
    expect(letter).toContain('Re: Courtesy Request to Review Account Reporting');
    expect(letter).not.toMatch(/Date of Birth|SSN|6789|Enclosures|Dispute Round/);
  });

  it('writes a goodwill letter to the creditor that claims no inaccuracy and asks for no reason code', async () => {
    openForm();
    chooseType('goodwill');
    expect(screen.queryByLabelText('Reason Code')).not.toBeInTheDocument();
    expect(reasonBox()).toHaveValue('');
    expect(reasonBox().placeholder).toMatch(/courtesy/i);
    expect(screen.getByRole('button', { name: 'Create Dispute' })).toBeDisabled();
    fireEvent.change(reasonBox(), { target: { value: 'I missed one payment during a hospital stay.' } });
    const letter = await submit(null);

    expect(getLLMConfig).not.toHaveBeenCalled();
    expect(persistMock.mock.calls[0][0]).toMatchObject({ reasonCodes: [], generatedByAi: false });
    expect(letter).toContain('Beta Bank\n2 Beta Road\nDallas, TX 75201');
    expect(letter).toContain('Re: Goodwill Adjustment Request');
    expect(letter).toContain('I missed one payment during a hospital stay.');
    expect(letter).not.toMatch(/inaccurate|should be removed|Reason for this request/i);
    expect(letter).not.toMatch(/Date of Birth|SSN|6789|Enclosures|Dispute Round/);
  });

  it.each(['standard', 'direct_creditor'])('writes a %s letter from the template, with no AI provider', async (type) => {
    openForm();
    chooseType(type);
    const letter = await submit();

    expect(letter).toContain('Beta Bank');
    expect(getLLMConfig).not.toHaveBeenCalled();
    expect(persistMock.mock.calls[0][0]).toMatchObject({ generatedByAi: false });
  });

  const post = async (body: Record<string, unknown>) => {
    const { POST } = await import('@/app/api/workspace/disputes/route');
    return POST(new NextRequest('http://localhost/api/workspace/disputes', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'client-1', negativeItemId: 'n-1', bureau: 'transunion', disputeReason: 'Please look.', reasonCodes: ['wrong_balance'], ...body }),
    }));
  };

  it('asks a provider only when the request says AI', async () => {
    await post({ generationMethod: 'ai' });
    expect(getLLMConfig).toHaveBeenCalled();
  });

  it('refuses a generation method it does not know', async () => {
    expect((await post({ generationMethod: 'magic' })).status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a standard dispute', {}],
    ['a courtesy direct dispute', { targetRecipient: 'furnisher', methodology: 'direct_dispute' }],
    ['a goodwill methodology sent to a bureau', { targetRecipient: 'bureau', methodology: 'goodwill' }],
  ])('still needs a reason code for %s', async (_name, extra) => {
    expect((await post({ ...extra, reasonCodes: [] })).status).toBe(400);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it('does not offer goodwill for a collection', () => {
    openForm({ ...item, item_type: 'collection' });
    expect([...(screen.getByLabelText('Dispute Type') as HTMLSelectElement).options].map(option => option.value)).toEqual(['standard', 'direct_creditor']);
  });

  it.each([
    [{ target_recipient: 'furnisher', company_letter: true, creditor_name: 'Beta Bank' }, 'Creditor: Beta Bank'],
    [{ target_recipient: 'collector', company_letter: true, creditor_name: 'Alpha Collections' }, 'Collector: Alpha Collections'],
    [{ target_recipient: 'cfpb', company_letter: false, creditor_name: 'Beta Bank' }, 'CFPB'],
  ])('lists who a letter went to instead of a bureau: %o', (recipient, shownAs) => {
    render(<DisputesTab clientId="client-1" negativeItems={[]} disputes={[{ id: 'd', bureau: 'transunion', round: 1, dispute_type: 'standard', status: 'sent', dispute_reason: 'x', created_at: null, ...recipient } as unknown as Dispute]} />);

    expect(screen.getByText(new RegExp(`^${shownAs} • Round 1`))).toBeInTheDocument();
    expect(screen.queryByText(/TRANSUNION/)).not.toBeInTheDocument();
  });

  it('keeps what staff typed when the type changes, and restores the default only for an untouched box', () => {
    openForm();
    const prefilled = reasonBox().value;
    chooseType('goodwill');
    chooseType('standard');
    expect(reasonBox()).toHaveValue(prefilled);

    fireEvent.change(reasonBox(), { target: { value: 'Typed by staff.' } });
    chooseType('goodwill');
    chooseType('standard');
    expect(reasonBox()).toHaveValue('Typed by staff.');
  });

  it('names the creditor and the settings page when its address is missing', async () => {
    rowsByTable.set(negativeItemsTable, [{ id: 'n-1', clientId: 'client-1', creditAccountId: null, creditorName: 'Gamma Recovery', originalCreditor: null, itemType: 'late_payment', onTransunion: true, disposition: 'disputable' }]);
    openForm({ ...item, creditor_name: 'Gamma Recovery' });
    chooseType('direct_creditor');
    fireEvent.change(screen.getByLabelText('Reason Code'), { target: { value: 'wrong_balance' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Dispute' }));

    await waitFor(() => expect(toastError).toHaveBeenCalled(), { timeout: 30000 });
    expect(toastError.mock.calls[0][0]).toContain('Gamma Recovery');
    expect(toastError.mock.calls[0][0]).toContain('Settings > Creditor Addresses');
  });

  it('still shows a stored Method of Verification dispute', () => {
    render(<DisputesTab clientId="client-1" negativeItems={[]} disputes={[{ id: 'd', bureau: 'experian', round: 2, dispute_type: 'method_of_verification', status: 'sent', dispute_reason: 'x', created_at: '2026-01-01T00:00:00.000Z' } as unknown as Dispute]} />);

    expect(screen.getByText(/EXPERIAN • Round 2 • method_of_verification/)).toBeInTheDocument();
  });
});
