import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WizardProvider, useWizardContext } from '../WizardContext';
import { StaffFactsFields } from '../StaffFactsFields';
import type { Client, NegativeItem } from '../types';

const setupAutoSaveMock = vi.hoisted(() => vi.fn());

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));
vi.mock('@/hooks/useWizardDraft', () => ({
  hasDraft: () => false,
  getDraftMetadata: () => null,
  useWizardDraft: () => ({
    setupAutoSave: setupAutoSaveMock,
    clearDraft: vi.fn(),
    loadDraft: vi.fn(),
  }),
}));

const clientA: Client = { id: 'client-1', first_name: 'Jane', last_name: 'Client', email: 'j@example.com', phone: null, status: 'active' };
const clientB: Client = { id: 'client-2', first_name: 'John', last_name: 'Other', email: 'o@example.com', phone: null, status: 'active' };

const item1: NegativeItem = {
  id: 'neg-1', creditor_name: 'Bank One', original_creditor: null, account_number: '1111', item_type: 'collection',
  amount: 50000, date_reported: '2026-01-01', bureau: 'combined', bureaus: ['experian', 'equifax'],
  on_experian: true, on_equifax: true, on_transunion: false, risk_severity: 'high', recommended_action: 'dispute',
};
const item2: NegativeItem = {
  id: 'neg-2', creditor_name: 'Bank Two', original_creditor: null, account_number: '2222', item_type: 'collection',
  amount: 25000, date_reported: '2026-01-01', bureau: 'combined', bureaus: ['experian'],
  on_experian: true, on_equifax: false, on_transunion: false, risk_severity: 'medium', recommended_action: 'dispute',
};

function Harness() {
  const ctx = useWizardContext();
  return (
    <div>
      <button type="button" onClick={() => ctx.handleSelectClient(clientA)}>Select Client</button>
      <button type="button" onClick={() => {
        ctx.setSelectedItems(['neg-1', 'neg-2']);
        ctx.setSelectedBureaus(['experian', 'equifax']);
        ctx.updateItemInstruction('neg-1', 'preset', 'wrong_balance');
        ctx.updateItemInstruction('neg-2', 'preset', 'wrong_balance');
      }}>Select Items</button>
      <button type="button" onClick={() => void ctx.generateLetters()}>Generate</button>
      <button type="button" onClick={() => ctx.setSelectedItems(['neg-1'])}>Drop Item 2</button>
      <button type="button" onClick={() => ctx.handleToggleBureau('equifax')}>Drop Equifax</button>
      <button type="button" onClick={() => ctx.setDisputeRound(2)}>Change Round</button>
      <button type="button" onClick={() => ctx.setTargetRecipient('creditor')}>Change Recipient</button>
      <button type="button" onClick={() => ctx.handleSelectClient(clientB)}>Change Client</button>
      <div data-testid="loaded-items">{ctx.negativeItems.length}</div>
      <div data-testid="letters-count">{ctx.generatedLetters.length}</div>
      <div data-testid="history-questions-count">{Object.keys(ctx.historyQuestions).length}</div>
      <div data-testid="failure">{ctx.generationFailure ?? ''}</div>
      <StaffFactsFields
        targets={ctx.staffFactTargets}
        drafts={ctx.staffFacts}
        setDrafts={ctx.setStaffFacts}
        historyQuestions={ctx.historyQuestions}
        withWrongField={ctx.generationMethod === 'template'}
      />
    </div>
  );
}

async function setupClientAndItems() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Select Client' })); });
  await waitFor(() => expect(screen.getByTestId('loaded-items')).toHaveTextContent('2'));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Select Items' })); });
}

function stubWizardFetch(generateResponses: Array<(body: Record<string, unknown>) => Response>) {
  const generateCalls: Array<Record<string, unknown>> = [];
  let index = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/api/workspace/disputes/drafts/generate')) {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      generateCalls.push(parsed);
      const responder = generateResponses[index++];
      return responder ? responder(parsed) : new Response(JSON.stringify({ dispute_id: `d-${index}`, letter_content: 'ok' }), { status: 200 });
    }
    if (url.includes('/api/workspace/clients/')) {
      return new Response(JSON.stringify({ negative_items: [item1, item2], personal_info_disputes: [], inquiry_disputes: [], documents: [], credit_reports: [], discrepancies: { total: 0, highSeverity: 0 }, quickActions: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ clients: [clientA, clientB], strategies: [], reason_codes: [] }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, generateCalls };
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe('wizard history questions end-to-end', () => {
  it('hides fields initially, reveals with dates after refusal, sends ids, resets on history changed, and never saves to draft', async () => {
    const { generateCalls } = stubWizardFetch([
      // Run 1: experian refuses with earlier_result for neg-1; equifax succeeds
      () => new Response(JSON.stringify({
        error: 'The dispute sent on 10/1/2026 covered several items.',
        code: 'BUREAU_TEMPLATE_REFUSED',
        missing_fact: 'response result',
        history_questions: [{
          item_id: 'neg-1',
          bureau: 'experian',
          question: 'earlier_result',
          disputes: [{ id: 'd-comb-1', sent_date: '2026-10-01' }],
        }],
      }), { status: 422 }),
      () => new Response(JSON.stringify({ dispute_id: 'draft-eq', letter_content: 'Equifax letter' }), { status: 200 }),
      // Run 2: experian refuses with history_changed -> new date Nov 5, 2026 (equifax is reused from cache!)
      () => new Response(JSON.stringify({
        error: "Bank One's dispute history changed since you answered. Check the dispute sent on 11/5/2026 and answer again.",
        code: 'BUREAU_TEMPLATE_REFUSED',
        missing_fact: 'response result',
        history_questions: [{
          item_id: 'neg-1',
          bureau: 'experian',
          question: 'earlier_result',
          disputes: [{ id: 'd-comb-2', sent_date: '2026-11-05' }],
          history_changed: true,
        }],
      }), { status: 422 }),
      // Run 3: experian succeeds with new id d-comb-2
      () => new Response(JSON.stringify({ dispute_id: 'draft-exp', letter_content: 'Experian letter' }), { status: 200 }),
    ]);

    render(<WizardProvider><Harness /></WizardProvider>);
    await setupClientAndItems();

    // Fields are hidden by default
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();

    // Run 1: Experian refuses, Equifax generates
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Generate' })); });
    await waitFor(() => expect(screen.getByLabelText(/Oct 1, 2026/)).toBeInTheDocument());
    expect(screen.getByTestId('letters-count')).toHaveTextContent('1');
    expect(screen.getByRole('status')).toHaveTextContent(/Oct 1, 2026/);

    // Staff answers Experian for d-comb-1; Equifax's generated letter stays intact
    fireEvent.change(screen.getByLabelText(/Oct 1, 2026/), { target: { value: 'verified' } });
    expect(screen.getByTestId('letters-count')).toHaveTextContent('1');

    // Run 2: Sends d-comb-1; server says history changed to d-comb-2 (Nov 5, 2026)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Generate' })); });
    await waitFor(() => expect(screen.getByLabelText(/Nov 5, 2026/)).toBeInTheDocument());
    expect(generateCalls[2].staffFactsByItem).toEqual({
      'neg-1': { earlierResult: { disputeId: 'd-comb-1', result: 'verified' } },
    });
    // Old answer was cleared and new date is shown with alert
    expect(screen.getByLabelText(/Nov 5, 2026/)).toHaveValue('');
    expect(screen.getByRole('alert')).toHaveTextContent(/history changed/i);

    // Run 3: Staff answers for d-comb-2; Equifax letter reused, Experian succeeds
    fireEvent.change(screen.getByLabelText(/Nov 5, 2026/), { target: { value: 'updated' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Generate' })); });
    await waitFor(() => expect(screen.getByTestId('letters-count')).toHaveTextContent('2'));
    expect(generateCalls[3].staffFactsByItem).toEqual({
      'neg-1': { earlierResult: { disputeId: 'd-comb-2', result: 'updated' } },
    });
    // Equifax was only called once (reused from cache across retries)
    expect(generateCalls.filter(call => call.bureau === 'equifax')).toHaveLength(1);

    // Wizard drafts never persist staffFacts or historyQuestions
    for (const [draft] of setupAutoSaveMock.mock.calls) {
      expect(draft).not.toHaveProperty('staffFacts');
      expect(draft).not.toHaveProperty('historyQuestions');
    }
  });

  it('clears questions and answers that no longer apply when item, bureau, round, recipient, or client changes', async () => {
    stubWizardFetch([
      () => new Response(JSON.stringify({
        error: 'Check history.',
        code: 'BUREAU_TEMPLATE_REFUSED',
        missing_fact: 'response result',
        history_questions: [
          { item_id: 'neg-1', bureau: 'experian', question: 'earlier_result', disputes: [{ id: 'd1', sent_date: '2026-10-01' }] },
          { item_id: 'neg-2', bureau: 'experian', question: 'different_item', disputes: [{ id: 'u2', sent_date: '2026-10-02' }] },
        ],
      }), { status: 422 }),
      () => new Response(JSON.stringify({
        error: 'Check equifax.',
        code: 'BUREAU_TEMPLATE_REFUSED',
        missing_fact: 'response result',
        history_questions: [
          { item_id: 'neg-1', bureau: 'equifax', question: 'earlier_result', disputes: [{ id: 'd-eq', sent_date: '2026-10-03' }] },
        ],
      }), { status: 422 }),
    ]);

    render(<WizardProvider><Harness /></WizardProvider>);
    await setupClientAndItems();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Generate' })); });

    await waitFor(() => {
      expect(screen.getByLabelText(/Oct 1, 2026/)).toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: /Oct 2, 2026/ })).toBeInTheDocument();
      expect(screen.getByLabelText(/Oct 3, 2026/)).toBeInTheDocument();
    });

    // Dropping item 2 clears only item 2's question
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Drop Item 2' })); });
    expect(screen.queryByRole('checkbox', { name: /Oct 2, 2026/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Oct 1, 2026/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Oct 3, 2026/)).toBeInTheDocument();

    // Dropping equifax clears only equifax's question
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Drop Equifax' })); });
    expect(screen.queryByLabelText(/Oct 3, 2026/)).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Oct 1, 2026/)).toBeInTheDocument();

    // Changing round clears remaining history questions
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Change Round' })); });
    expect(screen.queryByLabelText(/Oct 1, 2026/)).not.toBeInTheDocument();
  });

  it('clears questions when recipient changes', async () => {
    const refusal = () => new Response(JSON.stringify({
      error: 'Check history.',
      code: 'BUREAU_TEMPLATE_REFUSED',
      missing_fact: 'response result',
      history_questions: [
        { item_id: 'neg-1', bureau: 'experian', question: 'earlier_result', disputes: [{ id: 'd1', sent_date: '2026-10-01' }] },
      ],
    }), { status: 422 });
    stubWizardFetch([refusal]);

    render(<WizardProvider><Harness /></WizardProvider>);
    await setupClientAndItems();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Drop Equifax' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Generate' })); });
    await waitFor(() => expect(screen.getByLabelText(/Oct 1, 2026/)).toBeInTheDocument());

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Change Recipient' })); });
    expect(screen.queryByLabelText(/Oct 1, 2026/)).not.toBeInTheDocument();
  });

  it('clears questions when client changes', async () => {
    const refusal = () => new Response(JSON.stringify({
      error: 'Check history.',
      code: 'BUREAU_TEMPLATE_REFUSED',
      missing_fact: 'response result',
      history_questions: [
        { item_id: 'neg-1', bureau: 'experian', question: 'earlier_result', disputes: [{ id: 'd1', sent_date: '2026-10-01' }] },
      ],
    }), { status: 422 });
    stubWizardFetch([refusal]);

    render(<WizardProvider><Harness /></WizardProvider>);
    await setupClientAndItems();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Drop Equifax' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Generate' })); });
    await waitFor(() => expect(screen.getByLabelText(/Oct 1, 2026/)).toBeInTheDocument());

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Change Client' })); });
    expect(screen.queryByLabelText(/Oct 1, 2026/)).not.toBeInTheDocument();
  });

  it('clears a result chosen while an unanswered retry is in flight when the delayed response names a newer dispute without history_changed', async () => {
    let resolveDelayed!: (value: Response) => void;
    let callCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/workspace/disputes/drafts/generate')) {
        callCount += 1;
        if (callCount === 1) {
          return new Response(JSON.stringify({
            error: 'Dispute A covered several items.',
            code: 'BUREAU_TEMPLATE_REFUSED',
            missing_fact: 'response result',
            history_questions: [{
              item_id: 'neg-1',
              bureau: 'experian',
              question: 'earlier_result',
              disputes: [{ id: 'd-A', sent_date: '2026-10-01' }],
            }],
          }), { status: 422 });
        }
        return new Promise<Response>((resolve) => { resolveDelayed = resolve; });
      }
      if (url.includes('/api/workspace/clients/')) {
        return new Response(JSON.stringify({ negative_items: [item1, item2], personal_info_disputes: [], inquiry_disputes: [], documents: [], credit_reports: [], discrepancies: { total: 0, highSeverity: 0 }, quickActions: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ clients: [clientA, clientB], strategies: [], reason_codes: [] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<WizardProvider><Harness /></WizardProvider>);
    await setupClientAndItems();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Drop Equifax' })); });

    // Run 1 shows question for dispute A (Oct 1, 2026)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Generate' })); });
    await waitFor(() => expect(screen.getByLabelText(/Oct 1, 2026/)).toBeInTheDocument());

    // Run 2 starts while question A is still unanswered
    act(() => { fireEvent.click(screen.getByRole('button', { name: 'Generate' })); });
    await waitFor(() => expect(resolveDelayed).toBeTypeOf('function'));

    // While Run 2 is in flight, staff chooses 'verified' for question A
    await act(async () => {
      fireEvent.change(screen.getByLabelText(/Oct 1, 2026/), { target: { value: 'verified' } });
    });
    expect(screen.getByLabelText(/Oct 1, 2026/)).toHaveValue('verified');

    // Delayed response arrives asking about newer dispute B (Nov 5, 2026), with NO history_changed flag
    await act(async () => {
      resolveDelayed(new Response(JSON.stringify({
        error: 'Dispute B covered several items.',
        code: 'BUREAU_TEMPLATE_REFUSED',
        missing_fact: 'response result',
        history_questions: [{
          item_id: 'neg-1',
          bureau: 'experian',
          question: 'earlier_result',
          disputes: [{ id: 'd-B', sent_date: '2026-11-05' }],
        }],
      }), { status: 422 }));
    });

    // Question updates to Nov 5, 2026 AND the answer chosen for A must be cleared (never attached to B)
    await waitFor(() => expect(screen.getByLabelText(/Nov 5, 2026/)).toBeInTheDocument());
    expect(screen.getByLabelText(/Nov 5, 2026/)).toHaveValue('');
  });

  it.each([
    ['client', 'Change Client'],
    ['recipient', 'Change Recipient'],
    ['round', 'Change Round'],
    ['items', 'Drop Item 2'],
    ['bureaus', 'Drop Equifax'],
  ])('ignores late history questions from a generation run started before %s changed', async (_label, buttonName) => {
    let resolveDelayed!: (value: Response) => void;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/workspace/disputes/drafts/generate')) {
        return new Promise<Response>((resolve) => { resolveDelayed = resolve; });
      }
      if (url.includes('/api/workspace/clients/')) {
        return new Response(JSON.stringify({ negative_items: [item1, item2], personal_info_disputes: [], inquiry_disputes: [], documents: [], credit_reports: [], discrepancies: { total: 0, highSeverity: 0 }, quickActions: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ clients: [clientA, clientB], strategies: [], reason_codes: [] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<WizardProvider><Harness /></WizardProvider>);
    await setupClientAndItems();

    // Start generation (stays pending)
    act(() => { fireEvent.click(screen.getByRole('button', { name: 'Generate' })); });
    await waitFor(() => expect(resolveDelayed).toBeTypeOf('function'));

    // Change wizard context before the delayed response resolves
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: buttonName })); });

    // Late refusal arrives for the previous context
    await act(async () => {
      resolveDelayed(new Response(JSON.stringify({
        error: 'Late refusal.',
        code: 'BUREAU_TEMPLATE_REFUSED',
        missing_fact: 'response result',
        history_questions: [{
          item_id: 'neg-1',
          bureau: 'experian',
          question: 'earlier_result',
          disputes: [{ id: 'd-late', sent_date: '2026-10-01' }],
        }],
      }), { status: 422 }));
    });

    // Late history question must be ignored both in rendered UI and wizard state
    expect(screen.queryByLabelText(/Oct 1, 2026/)).not.toBeInTheDocument();
    expect(screen.getByTestId('history-questions-count')).toHaveTextContent('0');
  });
});
