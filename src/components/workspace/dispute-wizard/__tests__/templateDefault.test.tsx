import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WizardProvider, useWizardContext } from '../WizardContext';
import { StepConfigure } from '../StepConfigure';
import { WizardGenerateControls } from '../WizardGenerateControls';
import { WizardModals } from '../WizardModals';
import { useDisputeWizardOptions } from '../hooks/useDisputeWizardOptions';
import { highRiskClaimTargets } from '../services/highRiskClaims';
import type { LetterGenerationBuilderInput } from '../types/letter-generation';
import { clearWizardDraftMemory, useWizardDraft } from '@/hooks/useWizardDraft';

const toasts = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast: toasts }));

const originalFetch = global.fetch;
afterEach(() => { cleanup(); global.fetch = originalFetch; clearWizardDraftMemory(); vi.clearAllMocks(); });

const item = (id: string, creditorName: string, itemType = 'late_payment') => ({
  id, creditor_name: creditorName, original_creditor: null, item_type: itemType, amount: 100, date_reported: null,
  bureau: null, bureaus: ['transunion'], on_transunion: true, on_experian: false, on_equifax: false,
  risk_severity: 'medium', recommended_action: null, disposition: 'disputable',
});

let wizard: ReturnType<typeof useWizardContext>;
const publish = (ctx: ReturnType<typeof useWizardContext>) => { wizard = ctx; };
function ConfigureStep() {
  publish(useWizardContext());
  return <><StepConfigure /><WizardGenerateControls /><WizardModals /></>;
}

const client = { id: 'c-1', first_name: 'Jane', last_name: 'Client' };
type Handler = (url: string, init?: RequestInit) => { status?: number; body: unknown } | undefined;
function stubFetch(handler: Handler = () => undefined, items = [item('n-1', 'Alpha Lending')]) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const answer = handler(url, init) ?? {
      body: url === '/api/workspace/clients/c-1'
        ? { client, negative_items: items, personal_info_disputes: [], inquiry_disputes: [], credit_reports: [] }
        : url.startsWith('/api/workspace/clients?') ? { items: [client] } : {},
    };
    const status = answer.status ?? 200;
    return { ok: status < 400, status, json: async () => answer.body };
  });
  global.fetch = fetchMock as never;
  return fetchMock;
}

async function resume(draft: Record<string, unknown>) {
  await renderHook(() => useWizardDraft()).result.current.saveDraft({ selectedClientId: 'c-1', clientSearch: 'Jane', currentStep: 3, selectedItems: ['n-1'], ...draft });
  render(<WizardProvider><ConfigureStep /></WizardProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume Draft' }));
  await waitFor(() => expect(wizard.currentStep).toBe(3));
  await waitFor(() => expect(wizard.negativeItems.length).toBeGreaterThan(0));
}

describe('templates are the wizard default', () => {
  it('starts a new dispute in template mode', () => {
    expect(renderHook(() => useDisputeWizardOptions()).result.current.generationMethod).toBe('template');
  });

  it.each([[undefined, 'template'], ['ai', 'ai'], ['template', 'template']])('restores a draft saved with %s as %s', async (saved, restored) => {
    stubFetch();
    await resume(saved ? { generationMethod: saved } : {});
    expect(wizard.generationMethod).toBe(restored);
  });

  it('asks for each missing reason on the Configure step, then allows Generate', async () => {
    stubFetch(undefined, [item('n-1', 'Alpha Lending'), item('n-2', 'Beta Bank')]);
    await resume({ selectedItems: ['n-1', 'n-2'] });
    const generate = screen.getByRole('button', { name: /Generate Letters/ });
    expect(generate).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Dispute reason for Alpha Lending'), { target: { value: 'wrong_balance' } });
    expect(screen.queryByLabelText('Dispute reason for Alpha Lending')).not.toBeInTheDocument();
    expect(generate).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Dispute reason for Beta Bank'), { target: { value: 'wrong_status' } });

    expect(generate).toBeEnabled();
    expect(wizard.getStepValidation(3).errors).toEqual([]);
  });

  it('keeps typed instruction text when only its reason code is missing', async () => {
    stubFetch();
    await resume({ itemDisputeInstructions: new Map([['n-1', { itemId: 'n-1', instructionType: 'custom' as const, presetCode: 'custom', customText: 'The balance is off.' }]]) });

    fireEvent.change(screen.getByLabelText('Dispute reason for Alpha Lending'), { target: { value: 'wrong_balance' } });

    expect(wizard.getInstructionText('n-1')).toBe('The balance is off.');
    expect(screen.getByRole('button', { name: /Generate Letters/ })).toBeEnabled();
  });

  it('lets staff leave the Items step without reasons, so AI can still be chosen', async () => {
    stubFetch();
    await resume({});
    expect(wizard.getStepValidation(2).errors).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: /AI-Generated/ }));
    expect(screen.queryByLabelText('Dispute reason for Alpha Lending')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Analyze & Generate/ })).toBeEnabled();
  });

  it('says the strategy does not change a template bureau letter', async () => {
    stubFetch();
    await resume({});
    const line = 'The dispute strategy does not change a template bureau letter.';
    expect(screen.getByText(line)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /AI-Generated/ }));
    expect(screen.queryByText(line)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Template-Based/ }));
    act(() => wizard.setTargetRecipient('creditor'));
    expect(screen.queryByText(line)).not.toBeInTheDocument();
  });
});

describe('a high-risk claim on an item that gets no letter', () => {
  const strategy = { code: 'goodwill', name: 'Goodwill Request', targetRecipients: ['creditor'], roundRange: [1], description: '', bestFor: [] };
  const input = {
    selectedClientId: 'c-1', negativeItems: [item('n-1', 'Alpha Collections', 'collection'), item('n-2', 'Beta Bank')],
    selectedItems: ['n-1', 'n-2'], personalInfoItems: [], selectedPersonalItems: [], inquiryItems: [], selectedInquiryItems: [],
    generationMethod: 'template', effectiveAnalyses: [], effectiveSummary: null, selectedMethodology: 'goodwill', strategies: [strategy],
    selectedBureaus: ['transunion'], targetRecipient: 'creditor', disputeRound: 1, getItemReasonCode: () => 'not_mine',
  } as unknown as LetterGenerationBuilderInput;

  it('asks for confirmation only for the items that will be generated', () => {
    expect(highRiskClaimTargets(input).map(target => target.itemId)).toEqual(['n-2']);
  });

  it('still asks for every item of a bureau letter', () => {
    expect(highRiskClaimTargets({ ...input, targetRecipient: 'bureau' }).map(target => target.itemId)).toEqual(['n-1', 'n-2']);
  });
});

describe('the inline recipient address', () => {
  const saved = { normalizedName: 'alpha lending', entityType: 'furnisher', street: '1 Alpha Way', city: 'Dallas', state: 'TX', zip: '75201' };

  async function submit(name: string) {
    act(() => { wizard.setTargetRecipient('creditor'); });
    act(() => { wizard.setSelectedMethodology('goodwill'); });
    fireEvent.click(await screen.findByRole('button', { name: 'Add address inline' }));
    for (const [label, value] of [['name', name], ['street', '9 Other St'], ['city', 'Austin'], ['state', 'TX'], ['ZIP', '73301']]) {
      fireEvent.change(screen.getByLabelText(`Inline recipient ${label}`), { target: { value } });
    }
    fireEvent.click(screen.getByRole('button', { name: 'Save and use address' }));
  }
  const posts = (fetchMock: ReturnType<typeof stubFetch>) => fetchMock.mock.calls.filter(([url, init]) => init?.method === 'POST' && String(url) === '/api/workspace/creditor-addresses');

  it('uses the saved address when the name differs only in spacing and case', async () => {
    const fetchMock = stubFetch(url => url === '/api/workspace/creditor-addresses' ? { body: { addresses: [saved] } } : undefined);
    await resume({});
    act(() => { wizard.setTargetRecipient('creditor'); });
    await screen.findByText(/alpha lending — Dallas, TX/);
    await submit('  Alpha    LENDING ');

    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith('An address for alpha lending is already saved. It will be used.'));
    expect(posts(fetchMock)).toHaveLength(0);
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it('says the address exists when the server answers with a duplicate', async () => {
    let listed = false;
    stubFetch((url, init) => {
      if (url !== '/api/workspace/creditor-addresses') return undefined;
      if (init?.method === 'POST') { listed = true; return { status: 409, body: { error: 'exists', code: 'CREDITOR_ADDRESS_DUPLICATE' } }; }
      return { body: { addresses: listed ? [saved] : [] } };
    });
    await resume({});
    await submit('Alpha Lending');

    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith('An address for alpha lending is already saved. It will be used.'));
    expect(await screen.findByText(/alpha lending — Dallas, TX/)).toBeInTheDocument();
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it('still asks for a valid address when the server rejects what was typed', async () => {
    stubFetch((url, init) => url !== '/api/workspace/creditor-addresses' ? undefined
      : init?.method === 'POST' ? { status: 400, body: { error: 'bad' } } : { body: { addresses: [] } });
    await resume({});
    await submit('Alpha Lending');

    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith('Enter a complete, valid recipient address'));
  });
});

describe('an account that gets no letter, or a goodwill letter', () => {
  const strategies = [{ code: 'goodwill', name: 'Goodwill Request', targetRecipients: ['creditor'], roundRange: [1], description: '', bestFor: [] }];
  const handler: Handler = url => url === '/api/workspace/disputes/methodologies' ? { body: { methodologies: strategies } } : undefined;

  it.each([
    ['a collection the strategy does not suit', 'collection'],
    ['the account a goodwill letter is written for', 'late_payment'],
  ])('asks no reason for %s and does not block on one', async (_name, secondType) => {
    stubFetch(handler, [item('n-1', 'Alpha Lending'), item('n-2', 'Beta Bank', secondType)]);
    await resume({ selectedItems: ['n-1', 'n-2'] });
    act(() => { wizard.setTargetRecipient('creditor'); });
    act(() => { wizard.setSelectedMethodology('goodwill'); });
    await waitFor(() => expect(wizard.methodologies).toHaveLength(1));

    expect(screen.queryByLabelText(/Dispute reason for/)).not.toBeInTheDocument();
    expect(wizard.getStepValidation(3).errors).toEqual([]);
    expect(screen.getByRole('button', { name: /Generate Letters/ })).toBeEnabled();
  });
});

describe('the Configure step for assistive technology and a narrow screen', () => {
  async function open() {
    stubFetch(url => url === '/api/workspace/clients/c-1'
      ? { body: { client, negative_items: [item('n-1', 'Alpha Lending'), item('n-2', 'Beta Bank')], personal_info_disputes: [], inquiry_disputes: [], credit_reports: [{ id: 'r-1', file_name: 'report.pdf', bureau: 'experian', parse_status: 'completed' }] } }
      : url === '/api/workspace/disputes/methodologies' ? { body: { methodologies: [{ code: 'factual', name: 'Factual Dispute', targetRecipients: ['bureau'], roundRange: [1], description: '', bestFor: [] }] } } : undefined);
    await resume({ selectedItems: ['n-1', 'n-2'] });
    await waitFor(() => expect(wizard.methodologies).toHaveLength(1));
  }

  it('names the report picker', async () => {
    await open();
    expect(screen.getByRole('combobox', { name: 'Report Scope' })).toBeInTheDocument();
  });

  it('offers rounds, strategies and letter format as buttons that say which is chosen', async () => {
    await open();
    for (const [name, pressed] of [[/Round 1 - Bureau Dispute/, 'true'], [/Round 2 - Method/, 'false'], [/Factual Dispute/, 'true'], [/Combined Letter per Bureau/, 'false'], [/Individual Letter per Item/, 'true']] as const) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-pressed', expect.stringMatching(/true|false/));
      if (!String(name).includes('Combined') && !String(name).includes('Individual')) expect(screen.getByRole('button', { name })).toHaveAttribute('aria-pressed', pressed);
    }
  });

  it('stacks the two method buttons on a narrow screen', async () => {
    await open();
    expect(screen.getByRole('button', { name: /AI-Generated/ }).parentElement).toHaveClass('flex-col', 'sm:flex-row');
  });
});
