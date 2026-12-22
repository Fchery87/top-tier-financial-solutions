import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WizardProvider, useWizardContext } from '../WizardContext';
import { WizardGenerateControls } from '../WizardGenerateControls';
import { WizardModals } from '../WizardModals';
import { clearWizardDraftMemory, useWizardDraft } from '@/hooks/useWizardDraft';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; });

const item = {
  id: 'n-1', creditor_name: 'Alpha Lending', original_creditor: null, item_type: 'collection', amount: 100, date_reported: null,
  bureau: null, bureaus: ['transunion'], on_transunion: true, on_experian: false, on_equifax: false,
  risk_severity: 'medium', recommended_action: null, disposition: 'disputable',
};

let wizard: ReturnType<typeof useWizardContext>;
const publish = (ctx: ReturnType<typeof useWizardContext>) => { wizard = ctx; };
function ConfigureStep() {
  const ctx = useWizardContext();
  publish(ctx);
  return <>{ctx.renderValidationMessages()}<WizardGenerateControls /></>;
}

describe('template mode with an item that has no reason', () => {
  it('names the item, offers the way back and holds Generate', async () => {
    window.localStorage.clear();
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.startsWith('/api/workspace/dispute-cycles/')
        ? { id: 'cy-1', status: 'draft', clientId: 'c-1', cycleNumber: 1, client: { id: 'c-1', first_name: 'Jane', last_name: 'Client' }, items: [{ negativeItemId: 'n-1', bureaus: ['transunion'], reasonCode: 'wrong_balance', reasonText: 'Balance is wrong', evidenceDocumentIds: [] }] }
        : url === '/api/workspace/clients/c-1'
          ? { client: { id: 'c-1', first_name: 'Jane', last_name: 'Client' }, negative_items: [item], personal_info_disputes: [], inquiry_disputes: [], credit_reports: [] }
          : {};
      return { ok: true, status: 200, json: async () => body };
    }) as never;
    render(<WizardProvider prefill={{ clientId: 'c-1', cycleId: 'cy-1' }}><ConfigureStep /></WizardProvider>);
    await waitFor(() => expect(wizard.currentStep).toBe(3));
    const generate = screen.getByRole('button', { name: /Generate Letters/ });
    expect(generate).toBeEnabled();

    act(() => wizard.updateItemCustomReasonCode('n-1', ''));

    expect(screen.getByText(/Alpha Lending: Select at least one dispute reason code/)).toBeInTheDocument();
    expect(generate).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Back to items' }));
    expect(wizard.currentStep).toBe(2);
  });
});

describe('a recovered draft holding an item that is gone', () => {
  afterEach(() => clearWizardDraftMemory());

  it('leaves the item out, so no reason error names an id nobody can clear', async () => {
    const client = { id: 'c-1', first_name: 'Jane', last_name: 'Client' };
    await renderHook(() => useWizardDraft()).result.current.saveDraft({
      selectedClientId: 'c-1', clientSearch: 'Jane', currentStep: 3, generationMethod: 'template',
      selectedItems: ['n-1', 'n-gone'],
      itemDisputeInstructions: new Map([['n-1', { itemId: 'n-1', instructionType: 'preset' as const, presetCode: 'wrong_balance' }]]),
    });
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url === '/api/workspace/clients/c-1'
        ? { client, negative_items: [item], personal_info_disputes: [], inquiry_disputes: [], credit_reports: [] }
        : url.startsWith('/api/workspace/clients?') ? { items: [client] } : {};
      return { ok: true, status: 200, json: async () => body };
    }) as never;
    render(<WizardProvider><ConfigureStep /><WizardModals /></WizardProvider>);

    fireEvent.click(await screen.findByRole('button', { name: 'Resume Draft' }));
    await waitFor(() => expect(wizard.currentStep).toBe(3));

    expect(wizard.selectedItems).toEqual(['n-1']);
    expect(screen.queryByText(/n-gone/)).not.toBeInTheDocument();
  });
});
