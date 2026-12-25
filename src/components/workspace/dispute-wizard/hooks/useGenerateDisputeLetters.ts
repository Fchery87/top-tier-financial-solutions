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
import { BureauHistoryRefusalError } from '../services/historyQuestions';
import { useHighRiskConfirmations } from './useHighRiskConfirmations';
import type { HistoryQuestion } from '@/lib/bureau-letter-templates';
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
import type { LetterGenerationBuilderInput, LetterGenerationRequestPlan, StaffFactDraft, StaffFactQuestions } from '../types/letter-generation';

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
  historyQuestions?: Record<string, StaffFactQuestions>;
  onHistoryRefusal?: (questions: HistoryQuestion[]) => void;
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
  historyQuestions,
  onHistoryRefusal,
  generateLettersFromPlan,
  setCurrentStep,
  reviewStepId,
}: UseGenerateDisputeLettersOptions) {
  // Kept with its client: the message can name a creditor, so it never shows under another client.
  const clientId = selectedClient?.id ?? null;
  const [failure, setFailure] = React.useState<{ clientId: string | null; message: string } | null>(null);
  const generationFailure = failure && failure.clientId === clientId ? failure.message : null;
  const setGenerationFailure = React.useCallback((message: string | null) => setFailure(message === null ? null : { clientId, message }), [clientId]);

  // Monotonic token incremented whenever the generation context changes, so late responses from an
  // earlier client, recipient, round, item selection, or bureau selection are ignored.
  const generationContextKey = React.useMemo(() => JSON.stringify([
    clientId ?? '',
    targetRecipient,
    disputeRound,
    [...selectedItems].sort(),
    [...selectedPersonalItems].sort(),
    [...selectedInquiryItems].sort(),
    [...selectedBureaus].sort(),
  ]), [clientId, targetRecipient, disputeRound, selectedItems, selectedPersonalItems, selectedInquiryItems, selectedBureaus]);
  const contextTokenRef = React.useRef(0);
  const lastContextKeyRef = React.useRef(generationContextKey);
  React.useEffect(() => {
    if (lastContextKeyRef.current !== generationContextKey) {
      lastContextKeyRef.current = generationContextKey;
      contextTokenRef.current += 1;
    }
  }, [generationContextKey]);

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
      historyQuestions,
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
    historyQuestions,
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

    const runToken = contextTokenRef.current;
    const isCurrentRun = () => contextTokenRef.current === runToken;
    const failures: string[] = [];
    const { letters } = await generateLettersFromPlan(generationPlan.requests, {
      onError: (error, request) => {
        if (!isCurrentRun()) return;
        if (error instanceof HighRiskConfirmationRequiredError) {
          const message = `Could not generate the ${request.bureau} letter. ${error.message}`;
          toast.error(message);
          failures.push(message);
          for (const item of request.items) refreshClientConfirmation({ itemKind: item.kind, itemId: item.id });
          return;
        }
        if (error instanceof BureauHistoryRefusalError) {
          onHistoryRefusal?.(error.questions);
          const accountName = !request.combined && request.items[0]?.creditorName ? ` for ${request.items[0].creditorName}` : '';
          const message = `Could not generate the ${request.bureau} letter${accountName}: ${error.message}`;
          toast.error(message);
          failures.push(message);
          return;
        }
        console.error(request.combined ? 'Error generating combined letter:' : 'Error generating letter:', error);
        // A creditor or collector letter has no bureau, so it is named by its creditor.
        const company = request.body.targetRecipient === 'creditor' || request.body.targetRecipient === 'collector';
        const accountName = !company && !request.combined && request.items[0]?.creditorName ? ` for ${request.items[0].creditorName}` : '';
        const message = `Could not generate the ${(company && request.items[0]?.creditorName) || request.bureau} letter${accountName}: ${error instanceof Error ? error.message : 'Unknown error'}`;
        toast.error(message);
        failures.push(message);
      },
    });

    if (!isCurrentRun()) return;
    // Kept on screen after the toasts fade: a refused letter must not look like one that was never needed.
    if (failures.length > 0) setGenerationFailure([...new Set(failures)].join('\n'));
    // Nothing to review, so stay on the configure step where the failure is shown.
    if (letters.length === 0) {
      if (failures.length === 0) setGenerationFailure('No letters were generated. Check the selected items and try again.');
      return;
    }
    setCurrentStep(reviewStepId);
  }, [builderInput, confirmationFor, generateLettersFromPlan, onHistoryRefusal, refreshClientConfirmation, setCurrentStep, setGenerationFailure, reviewStepId]);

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
