import * as React from 'react';
import { Button } from '@/components/ui/Button';
import { AlertCircle, AlertTriangle } from 'lucide-react';
import {
  validateStep1,
  validateStep2,
  getStep2ItemErrors,
  validateStep3,
  validateStep4,
} from '@/lib/dispute-wizard-validation';
import { getInstructionReasonCode } from './useItemDisputeInstructions';
import { type StepStatus } from '@/components/workspace/DisputeWizardProgressBar';
import {
  type Client,
  type GeneratedLetter,
  type GenerationMethod,
  type ItemDisputeInstruction,
  type TargetRecipient,
  WIZARD_STEPS,
} from '../types';

interface DiscrepancySummary {
  total: number;
  highSeverity: number;
}

interface UseWizardValidationOptions {
  currentStep: number;
  selectedClient: Client | null;
  selectedItems: string[];
  selectedPersonalItems: string[];
  selectedInquiryItems: string[];
  generationMethod: GenerationMethod;
  itemDisputeInstructions: Map<string, ItemDisputeInstruction>;
  selectedBureaus: string[];
  disputeRound: number;
  targetRecipient: TargetRecipient;
  priorDisputeId: string;
  discrepancySummary: DiscrepancySummary | null;
  generatedLetters: GeneratedLetter[];
  /**
   * The wizard opened past earlier steps (round list prefill): the Configure step also carries the
   * Client and Items checks, so jumping ahead never skips their validation.
   */
  requirePriorSteps?: boolean;
  /** Why a creditor or collector letter cannot be generated from this selection and strategy. */
  recipientBlocker?: string | null;
  /** Creditor names by item id, so a missing reason names the account. */
  itemNames?: Record<string, string>;
  /** The way back to the item step from the Configure step. */
  onBackToItems?: () => void;
  /** False for an item that gets no letter, or a letter that states no reason. */
  needsReason?: (itemId: string) => boolean;
}

export function useWizardValidation({
  currentStep,
  selectedClient,
  selectedItems,
  selectedPersonalItems,
  selectedInquiryItems,
  generationMethod,
  itemDisputeInstructions,
  selectedBureaus,
  disputeRound,
  targetRecipient,
  priorDisputeId,
  discrepancySummary,
  generatedLetters,
  requirePriorSteps = false,
  recipientBlocker = null,
  itemNames,
  onBackToItems,
  needsReason,
}: UseWizardValidationOptions) {
  const [validationErrors, setValidationErrors] = React.useState<Record<number, string[]>>({});
  const [validationWarnings, setValidationWarnings] = React.useState<Record<number, string[]>>({});

  /** A template prints the reason staff chose, so each account needs one. The method can be changed on Configure. */
  const templateReasonErrors = React.useCallback((onConfigure = false): string[] => {
    if (generationMethod !== 'template') return [];
    // A custom instruction counts only when it has text and the staff member chose its reason code; free text is
    // never a reason code.
    // The strategy is chosen on the Configure step, so what gets no letter is known only there.
    return selectedItems.filter(itemId => !onConfigure || (needsReason?.(itemId) ?? true)).flatMap(itemId => {
      const instruction = itemDisputeInstructions.get(itemId);
      const blank = instruction?.instructionType === 'custom' && !instruction.customText?.trim();
      const reasonCode = blank ? null : getInstructionReasonCode(instruction);
      const codes = reasonCode ? [reasonCode] : [];
      const name = itemNames?.[itemId];
      return name ? getStep2ItemErrors(itemId, codes, { creditor_name: name }) : validateStep2([itemId], { [itemId]: codes }).errors;
    });
  }, [generationMethod, itemDisputeInstructions, itemNames, needsReason, selectedItems]);

  const getStepValidation = React.useCallback((step: number): { errors: string[]; warnings: string[] } => {
    let validationResult: { errors: string[]; warnings: string[] } | null = null;
    const errors: string[] = [];
    const warnings: string[] = [];

    const itemStepErrors = () => {
      const stepErrors: string[] = [];
      const stepWarnings: string[] = [];
      const totalSelected = selectedItems.length + selectedPersonalItems.length + selectedInquiryItems.length;
      if (totalSelected === 0) {
        stepErrors.push('Please select at least one item to dispute');
      }

      if (generationMethod === 'template' && selectedItems.length > 0) {
        const chosen = Object.fromEntries(selectedItems.map(itemId => {
          const reasonCode = getInstructionReasonCode(itemDisputeInstructions.get(itemId));
          return [itemId, reasonCode ? [reasonCode] : []];
        }));
        stepWarnings.push(...validateStep2(selectedItems, chosen).warnings);
      }
      return { errors: stepErrors, warnings: stepWarnings };
    };

    switch (step) {
      case 1: validationResult = validateStep1(selectedClient?.id ?? null); break;
      case 2: {
        const itemStep = itemStepErrors();
        errors.push(...itemStep.errors);
        warnings.push(...itemStep.warnings);
        break;
      }
      case 3:
        if (requirePriorSteps) {
          errors.push(...validateStep1(selectedClient?.id ?? null).errors, ...itemStepErrors().errors);
        }
        errors.push(...templateReasonErrors(true));
        validationResult = validateStep3(selectedBureaus, disputeRound);
        if (recipientBlocker) errors.push(recipientBlocker);
        if (discrepancySummary?.highSeverity && discrepancySummary.highSeverity > 0) errors.push('Unable to proceed with high-severity discrepancies detected');
        if (targetRecipient === 'cfpb') {
          const totalSelected = selectedItems.length + selectedPersonalItems.length + selectedInquiryItems.length;
          if (totalSelected !== 1) errors.push('CFPB generation requires exactly one dispute item with one attributable CRA predecessor');
          if (!priorDisputeId.trim()) errors.push('A prior CRA dispute is required before CFPB generation');
        }
        break;
      case 4: validationResult = validateStep4(generatedLetters); break;
    }

    if (validationResult) { errors.push(...validationResult.errors); warnings.push(...validationResult.warnings); }
    return { errors, warnings };
  }, [
    discrepancySummary,
    disputeRound,
    generatedLetters,
    generationMethod,
    itemDisputeInstructions,
    priorDisputeId,
    recipientBlocker,
    requirePriorSteps,
    selectedBureaus,
    selectedClient,
    selectedInquiryItems.length,
    selectedItems,
    selectedPersonalItems.length,
    targetRecipient,
    templateReasonErrors,
  ]);

  const validateCurrentStep = React.useCallback((): boolean => {
    const { errors, warnings } = getStepValidation(currentStep);
    const newErrors = { ...validationErrors };
    const newWarnings = { ...validationWarnings };
    if (errors.length > 0) newErrors[currentStep] = errors; else delete newErrors[currentStep];
    if (warnings.length > 0) newWarnings[currentStep] = warnings; else delete newWarnings[currentStep];
    setValidationErrors(newErrors);
    setValidationWarnings(newWarnings);
    return errors.length === 0;
  }, [currentStep, getStepValidation, validationErrors, validationWarnings]);

  const canProceed = React.useCallback((): boolean => getStepValidation(currentStep).errors.length === 0, [currentStep, getStepValidation]);

  const renderValidationMessages = React.useCallback(() => {
    // Shown as soon as the method is chosen, because the Generate button it holds back cannot be pressed to ask.
    const missingReasons = currentStep === 3 ? templateReasonErrors(true) : [];
    const errors = [...new Set([...(validationErrors[currentStep] || []), ...missingReasons])];
    const warnings = validationWarnings[currentStep] || [];
    return (
      <>
        {errors.length > 0 && (
          <div className="bg-destructive/10 border border-destructive/25 rounded-lg p-4 mb-4">
            <div className="flex gap-3">
              <AlertCircle className="w-5 h-5 text-destructive flex-shrink-0 mt-0.5" />
              <div className="flex-1"><h3 className="font-semibold text-destructive mb-2">Validation Errors</h3><ul className="space-y-1">{errors.map((error, idx) => <li key={idx} className="text-destructive text-sm">• {error}</li>)}</ul>{missingReasons.length > 0 && onBackToItems && <Button variant="outline" size="sm" className="mt-3" onClick={onBackToItems}>Back to items</Button>}</div>
            </div>
          </div>
        )}
        {warnings.length > 0 && errors.length === 0 && (
          <div className="bg-warning/10 border border-warning/25 rounded-lg p-4 mb-4">
            <div className="flex gap-3">
              <AlertTriangle className="w-5 h-5 text-warning flex-shrink-0 mt-0.5" />
              <div className="flex-1"><h3 className="font-semibold text-foreground mb-2">Warnings</h3><ul className="space-y-1">{warnings.map((warning, idx) => <li key={idx} className="text-foreground text-sm">• {warning}</li>)}</ul></div>
            </div>
          </div>
        )}
      </>
    );
  }, [currentStep, onBackToItems, templateReasonErrors, validationErrors, validationWarnings]);

  const buildStepStatuses = React.useCallback((): StepStatus[] => {
    return WIZARD_STEPS.map((step) => {
      const stepErrors = validationErrors[step.id] || [];
      const stepWarnings = validationWarnings[step.id] || [];
      const isComplete = (step.id === 1 && selectedClient !== null) || (step.id === 2 && selectedItems.length > 0) || (step.id === 3 && selectedBureaus.length > 0) || (step.id === 4 && generatedLetters.length > 0);
      return { stepId: step.id, isComplete, hasErrors: stepErrors.length > 0, hasWarnings: stepWarnings.length > 0, isCurrentStep: currentStep === step.id };
    });
  }, [currentStep, generatedLetters.length, selectedBureaus.length, selectedClient, selectedItems.length, validationErrors, validationWarnings]);

  return {
    validationErrors,
    setValidationErrors,
    validationWarnings,
    setValidationWarnings,
    getStepValidation,
    validateCurrentStep,
    canProceed,
    renderValidationMessages,
    buildStepStatuses,
  };
}
