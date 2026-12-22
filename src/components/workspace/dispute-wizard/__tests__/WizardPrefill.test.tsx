import * as React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WizardProvider, useWizardContext } from '../WizardContext';
import { WizardPrefillNotice } from '../WizardPrefillNotice';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

// Wizard prefill from a round list (spec: Wizard prefill; preflight R15, S11).

const originalFetch = global.fetch;
const roundEntry = (negativeItemId: string, bureaus: string[], evidenceDocumentIds: string[]) => ({
  negativeItemId, bureaus, reasonCode: 'wrong_balance', reasonText: `Balance is wrong on ${negativeItemId}`, evidenceDocumentIds,
});
const negativeItem = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, creditor_name: `Creditor ${id}`, original_creditor: null, item_type: 'collection', amount: 100, date_reported: null,
  bureau: null, bureaus: ['transunion', 'experian'], on_transunion: true, on_experian: true, on_equifax: false,
  risk_severity: 'medium', recommended_action: null, disposition: 'disputable', ...overrides,
});

let cycleBody: Record<string, unknown>;
let clientItems: unknown[];
let clientDetailOk: boolean;

function route(url: string) {
  if (url.startsWith('/api/workspace/dispute-cycles/')) return cycleBody;
  if (url === '/api/workspace/clients/c-1') {
    return { client: { id: 'c-1', first_name: 'Jane', last_name: 'Client' }, negative_items: clientItems, personal_info_disputes: [], inquiry_disputes: [], credit_reports: [] };
  }
  return {};
}

function Probe() {
  const ctx = useWizardContext();
  return (
    <pre data-testid="probe">{JSON.stringify({
      step: ctx.currentStep,
      client: ctx.selectedClient?.id ?? null,
      items: ctx.selectedItems,
      bureaus: ctx.selectedBureaus,
      evidence: ctx.selectedEvidenceIds,
      cycle: ctx.disputeCycleId,
      round: ctx.disputeRound,
      method: ctx.generationMethod,
      instructions: Array.from(ctx.itemDisputeInstructions.values()),
      configureErrors: ctx.getStepValidation(3).errors,
    })}</pre>
  );
}

const probe = () => JSON.parse(screen.getByTestId('probe').textContent || '{}');

function renderWizard() {
  return render(
    <WizardProvider prefill={{ clientId: 'c-1', cycleId: 'cy-1' }}>
      <WizardPrefillNotice />
      <Probe />
    </WizardProvider>,
  );
}

describe('dispute wizard prefill from a round list', () => {
  beforeEach(() => {
    window.localStorage.clear();
    cycleBody = {
      id: 'cy-1', status: 'draft', clientId: 'c-1', cycleNumber: 2,
      client: { id: 'c-1', first_name: 'Jane', last_name: 'Client', email: null, phone: null, status: 'active' },
      items: [roundEntry('n-1', ['experian'], ['doc-1']), roundEntry('n-2', ['transunion', 'experian'], ['doc-2'])],
    };
    clientItems = [negativeItem('n-1'), negativeItem('n-2'), negativeItem('n-3')];
    clientDetailOk = true;
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const ok = clientDetailOk || String(input) !== '/api/workspace/clients/c-1';
      return { ok, status: ok ? 200 : 500, json: async () => route(String(input)) };
    }) as never;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('selects the client, its round items with their reasons, bureaus and evidence, and opens the Configure step', async () => {
    renderWizard();
    await waitFor(() => expect(probe().step).toBe(3));
    const state = probe();
    expect(state).toMatchObject({
      client: 'c-1',
      items: ['n-1', 'n-2'],
      bureaus: ['transunion', 'experian'],
      evidence: ['doc-1', 'doc-2'],
      cycle: 'cy-1',
      round: 2,
      method: 'template',
      configureErrors: [],
    });
    expect(state.instructions).toEqual([
      { itemId: 'n-1', instructionType: 'custom', presetCode: 'custom', customText: 'Balance is wrong on n-1', reasonCode: 'wrong_balance' },
      { itemId: 'n-2', instructionType: 'custom', presetCode: 'custom', customText: 'Balance is wrong on n-2', reasonCode: 'wrong_balance' },
    ]);
    expect(global.fetch).toHaveBeenCalledWith('/api/workspace/dispute-cycles/cy-1');
    expect(screen.queryByTestId('wizard-prefill-notice')).toBeNull();
  });

  it('shows which bureau was left out when a correction turned it off', async () => {
    clientItems = [negativeItem('n-1', { on_experian: false }), negativeItem('n-2')];
    renderWizard();
    await waitFor(() => expect(probe().step).toBe(3));
    expect(probe().items).toEqual(['n-2']);
    expect(screen.getByTestId('wizard-prefill-notice').textContent).toContain('Creditor n-1 is no longer reported by Experian');
  });

  it('says the round list was already used and stays on the first step', async () => {
    cycleBody = { ...cycleBody, status: 'ready' };
    renderWizard();
    await waitFor(() => expect(screen.getByTestId('wizard-prefill-notice').textContent).toContain('This round list was already used'));
    expect(probe()).toMatchObject({ step: 1, client: null, cycle: null, items: [] });
  });
  it('says the round list could not be loaded when the client items fail to load', async () => {
    clientDetailOk = false;
    renderWizard();
    await waitFor(() => expect(screen.getByTestId('wizard-prefill-notice').textContent).toContain('That round list could not be loaded'));
    expect(screen.getByTestId('wizard-prefill-notice').textContent).not.toContain('no longer on the client');
    expect(probe()).toMatchObject({ cycle: null, items: [] });
    expect(probe().step).not.toBe(3);
  });

  it('leaves the round to staff when the round list number is above 3', async () => {
    cycleBody = { ...cycleBody, cycleNumber: 4 };
    renderWizard();
    await waitFor(() => expect(probe().step).toBe(3));
    expect(probe()).toMatchObject({ round: 1, cycle: 'cy-1', items: ['n-1', 'n-2'] });
    expect(screen.getByTestId('wizard-prefill-notice').textContent).toContain('Round list 4: choose the round (1-3) for these letters');
  });
});

describe('dispute wizard opened for one secondary agency', () => {
  it('selects the client and only that agency, and opens the item step', async () => {
    window.localStorage.clear();
    clientItems = [negativeItem('n-1')];
    global.fetch = vi.fn(async (input: RequestInfo | URL) => ({ ok: true, status: 200, json: async () => route(String(input)) })) as never;
    render(
      <WizardProvider prefill={{ clientId: 'c-1', bureau: 'ars' }}>
        <Probe />
      </WizardProvider>,
    );

    await waitFor(() => expect(probe().step).toBe(2));
    expect(probe()).toMatchObject({ client: 'c-1', bureaus: ['ars'], items: [], cycle: null });
    global.fetch = originalFetch;
  });
});
