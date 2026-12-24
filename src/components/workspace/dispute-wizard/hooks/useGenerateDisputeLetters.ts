import * as React from 'react';
import { toast } from 'sonner';
import { buildLetterGenerationPayload, buildSelectedDisputeItems, disputeItemKey, isPartialWrongField, itemGetsLetter, staffFactTargets } from '../services/buildLetterGenerationPayload';
import {
  claimBlockerText,
  HighRiskConfirmationRequiredError,
  highRiskClaimTargets,
  isClaimBlocked,
  itemKeyOfClaim,
} from '../services/highRiskClaims';
import { useHighRiskConfirmations } from './useHighRiskConfirmations';
import type {
  AIAnalysisResult,
  AIAnalysisSummary,
  Client,
  GenerationMethod,
  InquiryItem,
  Methodology,
  NegativeItem,
  PersonalInfoItem,
  TargetRecipient,
  RecipientAddress,
} from '../types';
import type { LetterGenerationBuilderInput, LetterGenerationRequestPlan, StaffFactDraft } from '../types/letter-generation';

interface UseGenerateDisputeLettersOptions {
  selectedClient: Client | null;
  negativeItems: NegativeItem[];
  selectedItems: string[];
  personalInfoItems: PersonalInfoItem[];
  selectedPersonalItems: string[];
  inquiryItems: InquiryItem[];
  selectedInquiryItems: string[];
  generationMethod: GenerationMethod;
  selectedReasonCodes: string[];
  aiAnalysisResults: AIAnalysisResult[];
  aiAnalysisSummary: AIAnalysisSummary | null;
  selectedMethodology: string;
  /** The loaded strategy list, so an AI recommendation that does not fit is left out. */
  strategies?: Methodology[];
  selectedBureaus: string[];
  targetRecipient: TargetRecipient;
  priorDisputeId: string;
  selectedDisputeType: string;
  disputeRound: number;
  customReason: string;
  combineItemsPerBureau: boolean;
  selectedEvidenceIds: string[];
  requestManualReview: boolean;
  getInstructionText: (itemId: string) => string;
  hasItemInstruction: (itemId: string) => boolean;
  getItemReasonCode: (itemId: string) => string | null;
  itemAppearsOnBureau: (item: NegativeItem, bureau: string) => boolean;
  /** Round list prefill: bureaus per round tradeline (see LetterGenerationBuilderInput). */
  itemBureaus?: Record<string, string[]>;
  /** Round list prefill: the dispute cycle sent with each letter request. */
  disputeCycleId?: string | null;
  recipientAddress?: RecipientAddress | null;
  dunningNoticeDate?: string;
  staffFacts?: Record<string, StaffFactDraft>;
  generateLettersFromPlan: (
    requests: LetterGenerationRequestPlan[],
    options?: { onError?: (error: unknown, request: LetterGenerationRequestPlan) => void },
  ) => Promise<{ letters: unknown[] }>;
  setCurrentStep: React.Dispatch<React.SetStateAction<number>>;
  reviewStepId: number;
}

export interface GenerateLettersOptions {
  /** Generate only the items with no unconfirmed high-risk claim. */
  readyOnly?: boolean;
}

export type GenerateLettersAnalysis = { analyses: AIAnalysisResult[]; summary: AIAnalysisSummary } | null;

export function useGenerateDisputeLetters({
  selectedClient,
  negativeItems,
  selectedItems,
  personalInfoItems,
  selectedPersonalItems,
  inquiryItems,
  selectedInquiryItems,
  generationMethod,
  selectedReasonCodes,
  aiAnalysisResults,
  aiAnalysisSummary,
  selectedMethodology,
  strategies,
  selectedBureaus,
  targetRecipient,
  priorDisputeId,
  selectedDisputeType,
  disputeRound,
  customReason,
  combineItemsPerBureau,
  selectedEvidenceIds,
  requestManualReview,
  getInstructionText,
  hasItemInstruction,
  getItemReasonCode,
  itemAppearsOnBureau,
  itemBureaus,
  disputeCycleId,
  recipientAddress,
  dunningNoticeDate,
  staffFacts,
  generateLettersFromPlan,
  setCurrentStep,
  reviewStepId,
}: UseGenerateDisputeLettersOptions) {
  const [generationFailure, setGenerationFailure] = React.useState<string | null>(null);

  const builderInput: LetterGenerationBuilderInput | null = React.useMemo(() => {
    if (!selectedClient) return null;
    return {
      selectedClientId: selectedClient.id,
      negativeItems,
      selectedItems,
      personalInfoItems,
      selectedPersonalItems,
      inquiryItems,
      selectedInquiryItems,
      generationMethod,
      selectedReasonCodes,
      effectiveAnalyses: aiAnalysisResults,
      effectiveSummary: aiAnalysisSummary,
      selectedMethodology,
      strategies,
      selectedBureaus,
      targetRecipient,
      priorDisputeId,
      selectedDisputeType,
      disputeRound,
      customReason,
      combineItemsPerBureau,
      selectedEvidenceIds,
      requestManualReview,
      getInstructionText,
      hasItemInstruction,
      getItemReasonCode,
      itemAppearsOnBureau,
      itemBureaus,
      disputeCycleId,
      recipientAddress,
      dunningNoticeDate,
      staffFacts,
    };
  }, [
    selectedClient,
    negativeItems,
    selectedItems,
    personalInfoItems,
    selectedPersonalItems,
    inquiryItems,
    selectedInquiryItems,
    generationMethod,
    selectedReasonCodes,
    aiAnalysisResults,
    aiAnalysisSummary,
    selectedMethodology,
    strategies,
    selectedBureaus,
    targetRecipient,
    priorDisputeId,
    selectedDisputeType,
    disputeRound,
    customReason,
    combineItemsPerBureau,
    selectedEvidenceIds,
    requestManualReview,
    getInstructionText,
    hasItemInstruction,
    getItemReasonCode,
    itemAppearsOnBureau,
    itemBureaus,
    disputeCycleId,
    recipientAddress,
    dunningNoticeDate,
    staffFacts,
  ]);

  const highRiskTargets = React.useMemo(() => (builderInput ? highRiskClaimTargets(builderInput) : []), [builderInput]);
  const {
    claims: highRiskClaims,
    requestingKey: requestingConfirmationKey,
    requestClientConfirmation,
    refreshClientConfirmation,
    confirmationFor,
  } = useHighRiskConfirmations({ clientId: selectedClient?.id, targets: highRiskTargets });

  const readyItemCount = React.useMemo(() => {
    if (!builderInput) return 0;
    const blocked = new Set(highRiskClaims.filter(isClaimBlocked).map(itemKeyOfClaim));
    return buildSelectedDisputeItems(builderInput)
      .filter(entry => itemGetsLetter(builderInput, entry) && !blocked.has(disputeItemKey(entry.kind, entry.payload.id)))
      .length;
  }, [builderInput, highRiskClaims]);

  const generateLetters = React.useCallback(async (analysisData?: GenerateLettersAnalysis, options: GenerateLettersOptions = {}) => {
    if (!builderInput) return;
    setGenerationFailure(null);

    const input: LetterGenerationBuilderInput = {
      ...builderInput,
      effectiveAnalyses: analysisData?.analyses || builderInput.effectiveAnalyses,
      effectiveSummary: analysisData?.summary || builderInput.effectiveSummary,
    };

    // AI analysis can add a high-risk code, so the claims are re-derived here.
    const blocked = highRiskClaimTargets(input).map(confirmationFor).filter(isClaimBlocked);
    const leftOut = new Set(options.readyOnly ? blocked.map(claim => claim.itemId) : []);

    // A half-filled wrong field is never dropped silently. An item left out of this run is checked when it is generated.
    const partial = input.generationMethod === 'template'
      ? staffFactTargets(input).find(target => !leftOut.has(target.itemId) && isPartialWrongField(input.staffFacts?.[target.key]))
      : undefined;
    if (partial) {
      const message = `Fill in the field, the reported value and the accurate value for ${partial.label} (${partial.bureau}), or clear all three.`;
      toast.error(message);
      setGenerationFailure(message);
      return;
    }

    if (blocked.length > 0 && !options.readyOnly) {
      toast.error(`Client confirmation is needed before these letters can be generated. ${blocked.map(claimBlockerText).join('; ')}.`);
      return;
    }

    const generationPlan = buildLetterGenerationPayload({
      ...input,
      excludedItemKeys: blocked.length > 0 ? new Set(blocked.map(itemKeyOfClaim)) : undefined,
    });
    if (generationPlan.selectedDisputeItems.length === 0) {
      setGenerationFailure('Select at least one item before generating letters.');
      return;
    }

    const failures: string[] = [];
    const { letters } = await generateLettersFromPlan(generationPlan.requests, {
      onError: (error, request) => {
        if (error instanceof HighRiskConfirmationRequiredError) {
          const message = `Could not generate the ${request.bureau} letter. ${error.message}`;
          toast.error(message);
          failures.push(message);
          for (const item of request.items) refreshClientConfirmation({ itemKind: item.kind, itemId: item.id });
          return;
        }
        console.error(request.combined ? 'Error generating combined letter:' : 'Error generating letter:', error);
        // A creditor or collector letter has no bureau, so it is named by its creditor.
        const company = request.body.targetRecipient === 'creditor' || request.body.targetRecipient === 'collector';
        const message = `Could not generate the ${(company && request.items[0]?.creditorName) || request.bureau} letter: ${error instanceof Error ? error.message : 'Unknown error'}`;
        toast.error(message);
        failures.push(message);
      },
    });

    // Kept on screen after the toasts fade: a refused letter must not look like one that was never needed.
    if (failures.length > 0) setGenerationFailure([...new Set(failures)].join('\n'));
    // Nothing to review, so stay on the configure step where the failure is shown.
    if (letters.length === 0) {
      if (failures.length === 0) setGenerationFailure('No letters were generated. Check the selected items and try again.');
      return;
    }
    setCurrentStep(reviewStepId);
  }, [builderInput, confirmationFor, generateLettersFromPlan, refreshClientConfirmation, setCurrentStep, reviewStepId]);

  const factTargets = React.useMemo(() => (builderInput ? staffFactTargets(builderInput) : []), [builderInput]);

  return {
    staffFactTargets: factTargets,
    generateLetters,
    generationFailure,
    highRiskClaims,
    readyItemCount,
    requestingConfirmationKey,
    requestClientConfirmation,
    refreshClientConfirmation,
  };
}
