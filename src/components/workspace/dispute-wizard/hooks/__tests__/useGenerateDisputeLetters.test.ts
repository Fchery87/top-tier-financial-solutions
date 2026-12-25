import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useGenerateDisputeLetters } from '../useGenerateDisputeLetters';
import { BureauHistoryRefusalError } from '../../services/historyQuestions';
import type { LetterGenerationRequestPlan } from '../../types/letter-generation';

const request = {
  bureau: 'experian',
  itemId: 'item-1',
  itemIds: ['item-1'],
  itemKind: 'tradeline',
  items: [{ kind: 'tradeline', id: 'item-1' }],
  combined: false,
  body: {},
} as unknown as LetterGenerationRequestPlan;

const payloadInputs = vi.hoisted(() => [] as unknown[]);

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

vi.mock('../../services/buildLetterGenerationPayload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/buildLetterGenerationPayload')>()),
  buildLetterGenerationPayload: (input: unknown) => (payloadInputs.push(input), { requests: [request], selectedDisputeItems: [{ kind: 'tradeline', payload: { id: 'item-1' } }] }),
}));

function options(overrides: Record<string, unknown>) {
  return {
    selectedClient: { id: 'client-1' },
    negativeItems: [],
    selectedItems: ['item-1'],
    personalInfoItems: [],
    selectedPersonalItems: [],
    inquiryItems: [],
    selectedInquiryItems: [],
    generationMethod: 'template',
    selectedReasonCodes: ['inaccurate_balance'],
    aiAnalysisResults: [],
    aiAnalysisSummary: null,
    selectedMethodology: 'factual',
    selectedBureaus: ['experian'],
    targetRecipient: 'bureau',
    priorDisputeId: '',
    selectedDisputeType: 'standard',
    disputeRound: 1,
    customReason: '',
    combineItemsPerBureau: false,
    selectedEvidenceIds: [],
    requestManualReview: false,
    getInstructionText: () => '',
    hasItemInstruction: () => false,
    getItemReasonCode: () => null,
    itemAppearsOnBureau: () => true,
    generateLettersFromPlan: vi.fn(),
    setCurrentStep: vi.fn(),
    reviewStepId: 3,
    ...overrides,
  } as never;
}

describe('useGenerateDisputeLetters', () => {
  it('stays on the configure step and keeps the server message when no letter is generated', async () => {
    const setCurrentStep = vi.fn();
    const generateLettersFromPlan = vi.fn(async (_requests, opts) => {
      opts?.onError?.(new Error('At least one reason code is required'), request);
      return { letters: [] };
    });

    const { result } = renderHook(() => useGenerateDisputeLetters(options({ generateLettersFromPlan, setCurrentStep })));

    await act(async () => { await result.current.generateLetters(); });

    expect(setCurrentStep).not.toHaveBeenCalled();
    expect(result.current.generationFailure).toBe('Could not generate the experian letter: At least one reason code is required');
  });

  it('advances to review and clears the failure once letters exist', async () => {
    const setCurrentStep = vi.fn();
    const generateLettersFromPlan = vi.fn(async () => ({ letters: [{ id: 'dispute-1' }] }));

    const { result } = renderHook(() => useGenerateDisputeLetters(options({ generateLettersFromPlan, setCurrentStep })));

    await act(async () => { await result.current.generateLetters(); });

    expect(setCurrentStep).toHaveBeenCalledWith(3);
    expect(result.current.generationFailure).toBeNull();
  });

  it('advances to review but keeps every refused letter when only some are generated', async () => {
    const setCurrentStep = vi.fn();
    const generateLettersFromPlan = vi.fn(async (_requests, opts) => {
      opts?.onError?.(new Error('Record the result for each item'), { ...request, bureau: 'equifax' });
      opts?.onError?.(new Error('At least one reason code is required'), request);
      return { letters: [{ id: 'dispute-1' }] };
    });
    const { result } = renderHook(() => useGenerateDisputeLetters(options({ generateLettersFromPlan, setCurrentStep })));

    await act(async () => { await result.current.generateLetters(); });

    expect(setCurrentStep).toHaveBeenCalledWith(3);
    expect(result.current.generationFailure).toBe([
      'Could not generate the equifax letter: Record the result for each item',
      'Could not generate the experian letter: At least one reason code is required',
    ].join('\n'));
  });

  it('generates the ready items when only a blocked item has a half-filled wrong field', async () => {
    const generateLettersFromPlan = vi.fn(async () => ({ letters: [{ id: 'dispute-1' }] }));
    const account = (id: string) => ({ id, creditor_name: id, item_type: 'collection', bureau: 'combined' });
    const { result } = renderHook(() => useGenerateDisputeLetters(options({
      generateLettersFromPlan,
      negativeItems: [account('item-1'), account('item-2')],
      selectedItems: ['item-1', 'item-2'],
      getItemReasonCode: (id: string) => id === 'item-2' ? 'identity_theft' : 'inaccurate_balance',
      staffFacts: { 'item-2:experian': { field: 'balance', reported: '', accurate: '', frivolousReason: '' } },
    })));

    await act(async () => { await result.current.generateLetters(undefined, { readyOnly: true }); });

    expect(result.current.generationFailure).toBeNull();
    expect(generateLettersFromPlan).toHaveBeenCalled();
  });

  it('drops the message when another client is chosen', async () => {
    const generateLettersFromPlan = vi.fn(async (_requests, opts) => { opts?.onError?.(new Error('refused'), request); return { letters: [{ id: 'dispute-1' }] }; });
    const { result, rerender } = renderHook((props: never) => useGenerateDisputeLetters(props), { initialProps: options({ generateLettersFromPlan }) });
    await act(async () => { await result.current.generateLetters(); });
    expect(result.current.generationFailure).toContain('refused');

    rerender(options({ generateLettersFromPlan, selectedClient: { id: 'client-2' } }));
    expect(result.current.generationFailure).toBeNull();
  });

  it('names the account when each item has its own bureau letter', async () => {
    const generateLettersFromPlan = vi.fn(async (_requests, opts) => {
      for (const creditorName of ['Alpha', 'Beta']) opts?.onError?.(new Error('refused'), { ...request, items: [{ kind: 'tradeline', id: creditorName, creditorName }] });
      return { letters: [] };
    });
    const { result } = renderHook(() => useGenerateDisputeLetters(options({ generateLettersFromPlan })));
    await act(async () => { await result.current.generateLetters(); });
    expect(result.current.generationFailure).toBe('Could not generate the experian letter for Alpha: refused\nCould not generate the experian letter for Beta: refused');
  });

  it('plans letters with the round list cycle and per-item bureaus', async () => {
    payloadInputs.length = 0;
    const generateLettersFromPlan = vi.fn(async () => ({ letters: [{ id: 'dispute-1' }] }));
    const { result } = renderHook(() => useGenerateDisputeLetters(options({
      generateLettersFromPlan,
      disputeCycleId: 'cycle-1',
      itemBureaus: { 'item-1': ['experian'] },
    })));

    await act(async () => { await result.current.generateLetters(); });

    expect(payloadInputs[0]).toMatchObject({ disputeCycleId: 'cycle-1', itemBureaus: { 'item-1': ['experian'] } });
  });

  it('forwards BureauHistoryRefusalError questions without clearing other bureaus', async () => {
    const onHistoryRefusal = vi.fn();
    const q1 = [{ itemId: 'item-1', bureau: 'experian', kind: 'earlier_result' as const, disputes: [{ id: 'd1', sentDate: '2026-10-01' }] }];
    const q2 = [{ itemId: 'item-1', bureau: 'equifax', kind: 'different_item' as const, disputes: [{ id: 'u1', sentDate: '2026-10-05' }] }];
    const generateLettersFromPlan = vi.fn(async (_requests, opts) => {
      opts?.onError?.(new BureauHistoryRefusalError('Choose result', q1), { ...request, bureau: 'experian' });
      opts?.onError?.(new BureauHistoryRefusalError('Confirm different item', q2), { ...request, bureau: 'equifax' });
      return { letters: [] };
    });
    const { result } = renderHook(() => useGenerateDisputeLetters(options({ generateLettersFromPlan, onHistoryRefusal })));

    await act(async () => { await result.current.generateLetters(); });

    expect(onHistoryRefusal).toHaveBeenNthCalledWith(1, q1);
    expect(onHistoryRefusal).toHaveBeenNthCalledWith(2, q2);
    expect(result.current.generationFailure).toContain('experian');
    expect(result.current.generationFailure).toContain('equifax');
  });
});
