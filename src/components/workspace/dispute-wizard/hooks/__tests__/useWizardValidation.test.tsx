import { describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useWizardValidation } from '../useWizardValidation';
import type { TargetRecipient } from '../../types';

function validationInput(generationMethod: 'ai' | 'template') {
  const targetRecipient: TargetRecipient = 'bureau';
  return {
    currentStep: 2,
    selectedClient: { id: 'client-1', first_name: 'Test', last_name: 'Client', email: null, phone: null, status: 'active' },
    selectedItems: ['item-1'],
    selectedPersonalItems: [],
    selectedInquiryItems: [],
    generationMethod,
    itemDisputeInstructions: new Map(),
    selectedBureaus: ['transunion'],
    disputeRound: 1,
    targetRecipient,
    priorDisputeId: '',
    discrepancySummary: null,
    generatedLetters: [],
  };
}

describe('useWizardValidation', () => {
  it('allows selected AI items without template instructions', () => {
    const { result } = renderHook(() => useWizardValidation(validationInput('ai')));

    expect(result.current.canProceed()).toBe(true);
  });

  it('requires a template instruction on the Configure step, not before the method can be chosen', () => {
    const items = renderHook(() => useWizardValidation(validationInput('template')));
    expect(items.result.current.canProceed()).toBe(true);

    const configure = renderHook(() => useWizardValidation({ ...validationInput('template'), currentStep: 3 }));
    expect(configure.result.current.canProceed()).toBe(false);
  });

  it('blocks CFPB generation without one eligible CRA predecessor', () => {
    const { result } = renderHook(() => useWizardValidation({
      ...validationInput('ai'),
      currentStep: 3,
      targetRecipient: 'cfpb',
      priorDisputeId: '',
    }));

    expect(result.current.canProceed()).toBe(false);
    expect(result.current.getStepValidation(3).errors).toContain('A prior CRA dispute is required before CFPB generation');
  });
  it('keeps the Items checks on the Configure step when the wizard opened there from a round list', () => {
    const atConfigure = { ...validationInput('template'), currentStep: 3 };
    const prefilled = renderHook(() => useWizardValidation({ ...atConfigure, requirePriorSteps: true }));
    expect(prefilled.result.current.canProceed()).toBe(false);
    expect(prefilled.result.current.getStepValidation(3).errors).toContain('Item item-1: Please select at least one dispute reason code');

    // The method can be switched to Template-Based on the Configure step, so the reason is asked for there too.
    const reached = renderHook(() => useWizardValidation(atConfigure));
    expect(reached.result.current.canProceed()).toBe(false);
    expect(renderHook(() => useWizardValidation({ ...atConfigure, generationMethod: 'ai' })).result.current.canProceed()).toBe(true);
  });

  it('passes the Configure step from a round list once every round item has its reason', () => {
    const { result } = renderHook(() => useWizardValidation({
      ...validationInput('template'),
      currentStep: 3,
      requirePriorSteps: true,
      itemDisputeInstructions: new Map([['item-1', { itemId: 'item-1', instructionType: 'custom' as const, presetCode: 'custom', customText: 'Not mine', reasonCode: 'not_mine' }]]),
    }));
    expect(result.current.canProceed()).toBe(true);
  });
});
