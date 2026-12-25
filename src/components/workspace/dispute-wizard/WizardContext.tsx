'use client';

import * as React from 'react';
import { needsStaffReason } from './services/buildLetterGenerationPayload';
import { useWizardDraft, type DraftMetadata } from '@/hooks/useWizardDraft';
import { type StepStatus } from '@/components/workspace/DisputeWizardProgressBar';
import { useLetterGeneration } from './hooks/useLetterGeneration';
import type { StaffFactTarget } from './services/buildLetterGenerationPayload';
import type { StaffFactDraft, StaffFactQuestions } from './types/letter-generation';
import {
  applyHistoryQuestions,
  clearHistoryAnswersFromDrafts,
  pruneRecordByKeys,
} from './services/historyQuestions';
import type { HistoryQuestion } from '@/lib/bureau-letter-templates';
import { useEvidenceSelection } from './hooks/useEvidenceSelection';
import { useAIAnalysis } from './hooks/useAIAnalysis';
import { useDisputeAutoSelection } from './hooks/useDisputeAutoSelection';
import { useDisputeItems } from './hooks/useDisputeItems';
import { useDisputeMethodologies } from './hooks/useDisputeMethodologies';
import { useDisputeIntelligence, type DiscrepancySummary } from './hooks/useDisputeIntelligence';
import { useWizardClients } from './hooks/useWizardClients';
import { useBulkDisputeSubmission } from './hooks/useBulkDisputeSubmission';
import { useDisputeWizardOptions } from './hooks/useDisputeWizardOptions';
import { useItemDisputeInstructions } from './hooks/useItemDisputeInstructions';
import { useLetterExportActions } from './hooks/useLetterExportActions';
import { useWizardValidation } from './hooks/useWizardValidation';
import { useWizardDraftRecovery } from './hooks/useWizardDraftRecovery';
import { useWizardOperationError } from './hooks/useWizardOperationError';
import { PREFILL_CLIENT_UNAVAILABLE, PREFILL_UNAVAILABLE, useWizardInitialLoad, type PrefillCycle, type PrefillCycleClient, type WizardPrefill } from './hooks/useWizardInitialLoad';
import { planCyclePrefill } from './services/cyclePrefill';
import { companyLetterBlocker, selectedForStrategy } from './services/strategyFit';
import { useSelectedClientDataLoad } from './hooks/useSelectedClientDataLoad';
import { useGenerateDisputeLetters, type GenerateLettersAnalysis, type GenerateLettersOptions } from './hooks/useGenerateDisputeLetters';
import { useWizardKeyboardNavigation } from './hooks/useWizardKeyboardNavigation';
import { useWizardNavigation } from './hooks/useWizardNavigation';
import {
  type Client,
  type NegativeItem,
  type PersonalInfoItem,
  type InquiryItem,
  type ItemDisputeInstruction,
  type ReasonCode,
  type TriageQuickAction,
  type EvidenceDocument,
  type Methodology,
  type AIAnalysisResult,
  type AIAnalysisSummary,
  type GeneratedLetter,
  type ItemTab,
  type TargetRecipient,
  type RecipientAddress,
  type GenerationMethod,
  type HighRiskItemClaim,
  itemAppearsOnBureau,
} from './types';

interface WizardContextValue {
  currentStep: number;
  setCurrentStep: React.Dispatch<React.SetStateAction<number>>;
  maxSteps: number;
  reviewStepId: number;

  clients: Client[];
  setClients: React.Dispatch<React.SetStateAction<Client[]>>;
  selectedClient: Client | null;
  setSelectedClient: React.Dispatch<React.SetStateAction<Client | null>>;
  clientSearch: string;
  setClientSearch: React.Dispatch<React.SetStateAction<string>>;
  loadingClients: boolean;
  setLoadingClients: React.Dispatch<React.SetStateAction<boolean>>;
  clientsError: string | null;
  setClientsError: React.Dispatch<React.SetStateAction<string | null>>;

  negativeItems: NegativeItem[];
  setNegativeItems: React.Dispatch<React.SetStateAction<NegativeItem[]>>;
  selectedItems: string[];
  setSelectedItems: React.Dispatch<React.SetStateAction<string[]>>;
  personalInfoItems: PersonalInfoItem[];
  setPersonalInfoItems: React.Dispatch<React.SetStateAction<PersonalInfoItem[]>>;
  selectedPersonalItems: string[];
  setSelectedPersonalItems: React.Dispatch<React.SetStateAction<string[]>>;
  inquiryItems: InquiryItem[];
  setInquiryItems: React.Dispatch<React.SetStateAction<InquiryItem[]>>;
  selectedInquiryItems: string[];
  setSelectedInquiryItems: React.Dispatch<React.SetStateAction<string[]>>;
  activeTab: ItemTab;
  setActiveTab: React.Dispatch<React.SetStateAction<ItemTab>>;
  loadingItems: boolean;
  setLoadingItems: React.Dispatch<React.SetStateAction<boolean>>;
  creditReports: { id: string; file_name: string; bureau: string | null; uploaded_at: string }[];
  setCreditReports: React.Dispatch<React.SetStateAction<{ id: string; file_name: string; bureau: string | null; uploaded_at: string }[]>>;
  selectedReportId: string | null;
  setSelectedReportId: React.Dispatch<React.SetStateAction<string | null>>;
  itemDisputeInstructions: Map<string, ItemDisputeInstruction>;
  setItemDisputeInstructions: React.Dispatch<React.SetStateAction<Map<string, ItemDisputeInstruction>>>;

  disputeRound: number;
  setDisputeRound: React.Dispatch<React.SetStateAction<number>>;
  targetRecipient: TargetRecipient;
  setTargetRecipient: React.Dispatch<React.SetStateAction<TargetRecipient>>;
  priorDisputeId: string;
  setPriorDisputeId: React.Dispatch<React.SetStateAction<string>>;
  selectedBureaus: string[];
  setSelectedBureaus: React.Dispatch<React.SetStateAction<string[]>>;
  generationMethod: GenerationMethod;
  setGenerationMethod: React.Dispatch<React.SetStateAction<GenerationMethod>>;
  combineItemsPerBureau: boolean;
  setCombineItemsPerBureau: React.Dispatch<React.SetStateAction<boolean>>;
  requestManualReview: boolean;
  setRequestManualReview: React.Dispatch<React.SetStateAction<boolean>>;

  methodologies: Methodology[];
  setMethodologies: React.Dispatch<React.SetStateAction<Methodology[]>>;
  selectedMethodology: string;
  setSelectedMethodology: React.Dispatch<React.SetStateAction<string>>;
  recommendedMethodology: string | null;
  methodologiesFailed: boolean;
  setRecommendedMethodology: React.Dispatch<React.SetStateAction<string | null>>;
  loadingMethodologies: boolean;
  setLoadingMethodologies: React.Dispatch<React.SetStateAction<boolean>>;

  aiAnalysisResults: AIAnalysisResult[];
  setAiAnalysisResults: React.Dispatch<React.SetStateAction<AIAnalysisResult[]>>;
  aiAnalysisSummary: AIAnalysisSummary | null;
  setAiAnalysisSummary: React.Dispatch<React.SetStateAction<AIAnalysisSummary | null>>;
  analyzingItems: boolean;
  setAnalyzingItems: React.Dispatch<React.SetStateAction<boolean>>;
  analysisProgress: number;
  setAnalysisProgress: React.Dispatch<React.SetStateAction<number>>;
  analysisTotalItems: number;
  setAnalysisTotalItems: React.Dispatch<React.SetStateAction<number>>;
  estimatedTimeRemaining: number | null;
  setEstimatedTimeRemaining: React.Dispatch<React.SetStateAction<number | null>>;
  autoSelecting: boolean;
  setAutoSelecting: React.Dispatch<React.SetStateAction<boolean>>;
  autoSelectSummary: string;
  setAutoSelectSummary: React.Dispatch<React.SetStateAction<string>>;
  failedAnalysisItems: Set<string>;
  setFailedAnalysisItems: React.Dispatch<React.SetStateAction<Set<string>>>;
  analysisRetryCount: number;
  setAnalysisRetryCount: React.Dispatch<React.SetStateAction<number>>;


  discrepancySummary: DiscrepancySummary | null;
  setDiscrepancySummary: React.Dispatch<React.SetStateAction<DiscrepancySummary | null>>;
  loadingDiscrepancies: boolean;
  setLoadingDiscrepancies: React.Dispatch<React.SetStateAction<boolean>>;

  triageQuickActions: TriageQuickAction[];
  setTriageQuickActions: React.Dispatch<React.SetStateAction<TriageQuickAction[]>>;
  historicalRecommendations: Record<string, string>;

  evidenceDocuments: EvidenceDocument[];
  setEvidenceDocuments: React.Dispatch<React.SetStateAction<EvidenceDocument[]>>;
  selectedEvidenceIds: string[];
  setSelectedEvidenceIds: React.Dispatch<React.SetStateAction<string[]>>;
  loadingEvidence: boolean;
  setLoadingEvidence: React.Dispatch<React.SetStateAction<boolean>>;
  showEvidenceUploadModal: boolean;
  setShowEvidenceUploadModal: React.Dispatch<React.SetStateAction<boolean>>;

  validationErrors: Record<number, string[]>;
  setValidationErrors: React.Dispatch<React.SetStateAction<Record<number, string[]>>>;
  validationWarnings: Record<number, string[]>;
  setValidationWarnings: React.Dispatch<React.SetStateAction<Record<number, string[]>>>;
  /** One entry per (selected item, high-risk claim type), with the client's confirmation state. */
  highRiskClaims: HighRiskItemClaim[];
  /** Selected items with no unconfirmed high-risk claim. */
  readyItemCount: number;
  requestingConfirmationKey: string | null;
  requestClientConfirmation: (claim: HighRiskItemClaim, documentIds: string[]) => Promise<void>;
  refreshClientConfirmation: (claim: Pick<HighRiskItemClaim, 'itemKind' | 'itemId'>) => void;

  operationError: string | null;
  setOperationError: React.Dispatch<React.SetStateAction<string | null>>;
  showErrorModal: boolean;
  setShowErrorModal: React.Dispatch<React.SetStateAction<boolean>>;

  showDraftRecovery: boolean;
  setShowDraftRecovery: React.Dispatch<React.SetStateAction<boolean>>;
  draftMetadata: DraftMetadata | null;
  setDraftMetadata: React.Dispatch<React.SetStateAction<DraftMetadata | null>>;

  selectedReasonCodes: string[];
  setSelectedReasonCodes: React.Dispatch<React.SetStateAction<string[]>>;
  selectedDisputeType: string;
  recipientAddress: RecipientAddress | null;
  dunningNoticeDate: string;
  setDunningNoticeDate: React.Dispatch<React.SetStateAction<string>>;
  setRecipientAddress: React.Dispatch<React.SetStateAction<RecipientAddress | null>>;
  staffFacts: Record<string, StaffFactDraft>;
  setStaffFacts: React.Dispatch<React.SetStateAction<Record<string, StaffFactDraft>>>;
  historyQuestions: Record<string, StaffFactQuestions>;
  staffFactTargets: StaffFactTarget[];

  generatedLetters: GeneratedLetter[];
  setGeneratedLetters: React.Dispatch<React.SetStateAction<GeneratedLetter[]>>;
  generating: boolean;
  setGenerating: React.Dispatch<React.SetStateAction<boolean>>;
  generationProgress: number;
  setGenerationProgress: React.Dispatch<React.SetStateAction<number>>;

  trackingNumbersByLetter: Record<string, string>;
  setTrackingNumbersByLetter: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  submissionMethodsByLetter: Record<string, string>;
  setSubmissionMethodsByLetter: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  bulkSendDate: string;
  setBulkSendDate: React.Dispatch<React.SetStateAction<string>>;
  markingAsSent: boolean;
  setMarkingAsSent: React.Dispatch<React.SetStateAction<boolean>>;
  bulkSentSuccess: boolean;
  sentLetterIds: ReadonlySet<string>;
  setBulkSentSuccess: React.Dispatch<React.SetStateAction<boolean>>;

  fetchClients: () => void;
  fetchNegativeItems: (clientId: string) => Promise<boolean>;
  keepLoadedItems: (ids: string[], kind?: 'account' | 'personal' | 'inquiry') => string[];
  fetchDiscrepancies: (clientId: string, reportId?: string | null) => Promise<void>;
  fetchTriage: (clientId: string) => Promise<void>;
  fetchEvidence: (clientId: string) => Promise<void>;
  fetchMethodologies: () => Promise<void>;
  fetchReasonCodes: (methodology?: string) => Promise<void>;
  analyzeItemsWithAI: (retryFailedOnly?: boolean) => Promise<{ analyses: AIAnalysisResult[]; summary: AIAnalysisSummary } | null>;
  autoSelectDisputableItems: () => Promise<void>;
  generateLetters: (analysisData?: GenerateLettersAnalysis, options?: GenerateLettersOptions) => Promise<void>;
  generationFailure: string | null;
  handleSelectClient: (client: Client) => void;
  handleToggleItem: (itemId: string) => void;
  handleToggleBureau: (bureau: string) => void;
  handleUploadEvidence: (files: File[]) => Promise<void>;
  handleRemoveEvidence: (documentId: string) => Promise<void>;
  handleBulkMarkAsSent: () => Promise<void>;
  validateCurrentStep: () => boolean;
  canProceed: () => boolean;
  getStepValidation: (step: number) => { errors: string[]; warnings: string[] };
  updateItemInstruction: (itemId: string, instructionType: 'preset' | 'custom', value: string) => void;
  updateItemCustomReasonCode: (itemId: string, reasonCode: string) => void;
  getInstructionText: (itemId: string) => string;
  copyToClipboard: (content: string, disputeId: string) => Promise<void>;
  downloadLetter: (content: string, filename: string, disputeId: string) => Promise<void>;
  buildStepStatuses: () => StepStatus[];
  handleStepClick: (stepId: number) => void;
  renderValidationMessages: () => React.ReactNode;
  wizardDraft: ReturnType<typeof useWizardDraft>;
  reasonCodes: ReasonCode[];
  customReason: string;

  /** Round list prefill: the dispute cycle the letters are generated from, or null. */
  disputeCycleId: string | null;
  /** Round list prefill: why the list was not used, or which parts were left out. */
  prefillNotices: string[];
  dismissPrefillNotices: () => void;
  /** Opens the wizard on the Configure step with the round list preselected. */
  preselectFromCycle: (cycle: PrefillCycle) => Promise<void>;
}

const WizardContext = React.createContext<WizardContextValue | null>(null);

export function useWizardContext() {
  const ctx = React.useContext(WizardContext);
  if (!ctx) throw new Error('useWizardContext must be used within WizardProvider');
  return ctx;
}

export function WizardProvider({ children, prefill = null }: { children: React.ReactNode; prefill?: WizardPrefill | null }) {
  const {
    currentStep,
    setCurrentStep,
    maxSteps,
    reviewStepId,
    handleStepClick,
  } = useWizardNavigation();

  const {
    clients,
    setClients,
    selectedClient,
    setSelectedClient,
    clientSearch,
    setClientSearch,
    loadingClients,
    setLoadingClients,
    clientsError,
    setClientsError,
    fetchClients,
  } = useWizardClients();

  const {
    itemDisputeInstructions,
    setItemDisputeInstructions,
    updateItemInstruction,
    getInstructionText,
    hasItemInstruction,
    updateItemCustomReasonCode,
    getItemReasonCode,
  } = useItemDisputeInstructions();

  const {
    disputeRound,
    setDisputeRound,
    targetRecipient,
    setTargetRecipient,
    priorDisputeId,
    setPriorDisputeId,
    selectedBureaus,
    setSelectedBureaus,
    generationMethod,
    setGenerationMethod,
    combineItemsPerBureau,
    setCombineItemsPerBureau,
    requestManualReview,
    setRequestManualReview,
    selectedReasonCodes,
    setSelectedReasonCodes,
    selectedDisputeType,
    customReason,
    recipientAddress,
    dunningNoticeDate,
    setDunningNoticeDate,
    setRecipientAddress,
    staffFacts,
    setStaffFacts,
    historyQuestions,
    setHistoryQuestions,
    handleToggleBureau,
  } = useDisputeWizardOptions();


  // Round list prefill (`?client=&cycle=`): only preselection; every step check and server gate still runs.
  const [disputeCycleId, setDisputeCycleId] = React.useState<string | null>(null);
  const [itemBureaus, setItemBureaus] = React.useState<Record<string, string[]> | undefined>(undefined);
  const [prefillNotices, setPrefillNotices] = React.useState<string[]>([]);
  const [pendingCycle, setPendingCycle] = React.useState<PrefillCycle | null>(null);
  const dismissPrefillNotices = React.useCallback(() => setPrefillNotices([]), []);

  const getGenerationMethodForItems = React.useCallback(() => generationMethod, [generationMethod]);
  const {
    negativeItems,
    setNegativeItems,
    selectedItems,
    setSelectedItems,
    personalInfoItems,
    setPersonalInfoItems,
    selectedPersonalItems,
    setSelectedPersonalItems,
    inquiryItems,
    setInquiryItems,
    selectedInquiryItems,
    setSelectedInquiryItems,
    activeTab,
    setActiveTab,
    loadingItems,
    setLoadingItems,
    creditReports,
    setCreditReports,
    selectedReportId,
    setSelectedReportId,
    fetchNegativeItems,
    keepLoadedItems,
    handleSelectClient: selectClientResettingItems,
    handleToggleItem,
  } = useDisputeItems({
    getGenerationMethod: getGenerationMethodForItems,
    setSelectedClient,
    setItemDisputeInstructions,
  });
  // A collection notice date belongs to one debt; it never carries over to another client or selection.
  const selectionKey = selectedItems.join(',');
  React.useEffect(() => { setDunningNoticeDate(''); }, [selectedClient?.id, selectionKey, setDunningNoticeDate]);

  // Refusals open history questions per item and bureau, and clear stale answers when history changed.
  const staffFactsRef = React.useRef(staffFacts);
  const historyQuestionsRef = React.useRef(historyQuestions);
  React.useEffect(() => { staffFactsRef.current = staffFacts; }, [staffFacts]);
  React.useEffect(() => { historyQuestionsRef.current = historyQuestions; }, [historyQuestions]);

  const handleHistoryRefusal = React.useCallback((incoming: HistoryQuestion[]) => {
    const updated = applyHistoryQuestions(historyQuestionsRef.current, staffFactsRef.current, incoming);
    historyQuestionsRef.current = updated.questions;
    staffFactsRef.current = updated.drafts;
    setHistoryQuestions(updated.questions);
    setStaffFacts(updated.drafts);
  }, [setHistoryQuestions, setStaffFacts]);

  // Changing client or recipient clears all history questions and staff facts.
  const prevClientIdRef = React.useRef(selectedClient?.id);
  const prevRecipientRef = React.useRef(targetRecipient);
  const prevRoundRef = React.useRef(disputeRound);
  React.useEffect(() => {
    if (prevClientIdRef.current !== selectedClient?.id || prevRecipientRef.current !== targetRecipient) {
      prevClientIdRef.current = selectedClient?.id;
      prevRecipientRef.current = targetRecipient;
      setStaffFacts({});
      setHistoryQuestions({});
    }
  }, [selectedClient?.id, targetRecipient, setStaffFacts, setHistoryQuestions]);

  // Changing round clears open history questions and history answers.
  React.useEffect(() => {
    if (prevRoundRef.current !== disputeRound) {
      prevRoundRef.current = disputeRound;
      setHistoryQuestions({});
      setStaffFacts(current => clearHistoryAnswersFromDrafts(current));
    }
  }, [disputeRound, setStaffFacts, setHistoryQuestions]);

  const getDisputeRoundForIntelligence = React.useCallback(() => disputeRound, [disputeRound]);
  const {
    discrepancySummary,
    setDiscrepancySummary,
    loadingDiscrepancies,
    setLoadingDiscrepancies,
    triageQuickActions,
    setTriageQuickActions,
    historicalRecommendations,
    fetchDiscrepancies,
    fetchTriage,
  } = useDisputeIntelligence({ getDisputeRound: getDisputeRoundForIntelligence });

  const {
    methodologies,
    setMethodologies,
    selectedMethodology,
    setSelectedMethodology,
    recommendedMethodology,
    setRecommendedMethodology,
    applyRecommendedMethodology,
    loadingMethodologies,
    setLoadingMethodologies,
    reasonCodes,
    fetchReasonCodes,
    fetchMethodologies,
    methodologiesFailed,
  } = useDisputeMethodologies({ selectedItems, negativeItems, disputeRound, historicalRecommendations, targetRecipient, setTargetRecipient });

  const {
    generatedLetters,
    setGeneratedLetters,
    generating,
    setGenerating,
    generationProgress,
    setGenerationProgress,
    generateLettersFromPlan,
  } = useLetterGeneration();

  const {
    operationError,
    setOperationError,
    showErrorModal,
    setShowErrorModal,
    showOperationError,
  } = useWizardOperationError();

  const getSelectedItemsForAnalysis = React.useCallback(() => selectedItems, [selectedItems]);
  const getDisputeRoundForAnalysis = React.useCallback(() => disputeRound, [disputeRound]);
  const handleRecommendedMethodology = React.useCallback((methodology: string) => {
    applyRecommendedMethodology(methodology);
  }, [applyRecommendedMethodology]);

  const {
    aiAnalysisResults,
    setAiAnalysisResults,
    aiAnalysisSummary,
    setAiAnalysisSummary,
    analyzingItems,
    setAnalyzingItems,
    analysisProgress,
    setAnalysisProgress,
    analysisTotalItems,
    setAnalysisTotalItems,
    estimatedTimeRemaining,
    setEstimatedTimeRemaining,
    failedAnalysisItems,
    setFailedAnalysisItems,
    analysisRetryCount,
    setAnalysisRetryCount,
    analyzeItemsWithAI,
  } = useAIAnalysis({
    getSelectedItems: getSelectedItemsForAnalysis,
    getDisputeRound: getDisputeRoundForAnalysis,
    onRecommendedMethodology: handleRecommendedMethodology,
    onOperationError: showOperationError,
  });

  const getClientIdForAutoSelection = React.useCallback(() => selectedClient?.id, [selectedClient]);
  const getDisputeRoundForAutoSelection = React.useCallback(() => disputeRound, [disputeRound]);
  const getGenerationMethodForAutoSelection = React.useCallback(() => generationMethod, [generationMethod]);
  const getNegativeItemCountForAutoSelection = React.useCallback(() => negativeItems.length, [negativeItems.length]);

  const {
    autoSelecting,
    setAutoSelecting,
    autoSelectSummary,
    setAutoSelectSummary,
    autoSelectDisputableItems,
  } = useDisputeAutoSelection({
    getClientId: getClientIdForAutoSelection,
    getDisputeRound: getDisputeRoundForAutoSelection,
    getGenerationMethod: getGenerationMethodForAutoSelection,
    getNegativeItemCount: getNegativeItemCountForAutoSelection,
    setSelectedItems,
    setItemDisputeInstructions,
    setSelectedMethodology: applyRecommendedMethodology,
    setRecommendedMethodology,
    setSelectedReasonCodes,
    setAiAnalysisResults,
    setAiAnalysisSummary,
  });

  const {
    evidenceDocuments,
    setEvidenceDocuments,
    selectedEvidenceIds,
    setSelectedEvidenceIds,
    loadingEvidence,
    setLoadingEvidence,
    showEvidenceUploadModal,
    setShowEvidenceUploadModal,
    fetchEvidence,
    handleUploadEvidence,
    handleRemoveEvidence,
  } = useEvidenceSelection({
    getClientId: () => selectedClient?.id,
    onOperationError: showOperationError,
  });

  const {
    showDraftRecovery,
    setShowDraftRecovery,
    draftMetadata,
    setDraftMetadata,
    wizardDraft,
  } = useWizardDraftRecovery({
    selectedClient,
    clientSearch,
    selectedItems,
    selectedPersonalItems,
    selectedInquiryItems,
    activeTab,
    itemDisputeInstructions,
    disputeRound,
    targetRecipient,
    selectedBureaus,
    generationMethod,
    combineItemsPerBureau,
    selectedMethodology,
    requestManualReview,
    selectedEvidenceIds,
    currentStep,
    selectedReasonCodes,
  });

  const getSelectedClientForSubmission = React.useCallback(() => selectedClient, [selectedClient]);
  const getGeneratedLettersForSubmission = React.useCallback(() => generatedLetters, [generatedLetters]);
  const getTargetRecipientForSubmission = React.useCallback(() => targetRecipient, [targetRecipient]);
  const {
    trackingNumbersByLetter,
    setTrackingNumbersByLetter,
    submissionMethodsByLetter,
    setSubmissionMethodsByLetter,
    bulkSendDate,
    setBulkSendDate,
    markingAsSent,
    setMarkingAsSent,
    bulkSentSuccess,
    sentLetterIds,
    setBulkSentSuccess,
    handleBulkMarkAsSent,
  } = useBulkDisputeSubmission({
    getSelectedClient: getSelectedClientForSubmission,
    getGeneratedLetters: getGeneratedLettersForSubmission,
    getTargetRecipient: getTargetRecipientForSubmission,
  });

  const {
    generateLetters,
    generationFailure,
    staffFactTargets,
    highRiskClaims,
    readyItemCount,
    requestingConfirmationKey,
    requestClientConfirmation,
    refreshClientConfirmation,
  } = useGenerateDisputeLetters({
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
    strategies: methodologies,
    selectedBureaus,
    targetRecipient,
    priorDisputeId,
    selectedDisputeType,
    disputeRound,
    customReason,
    staffFacts,
    historyQuestions,
    onHistoryRefusal: handleHistoryRefusal,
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
    generateLettersFromPlan,
    setCurrentStep,
    reviewStepId,
  });

  // Changing selected items or bureaus clears only facts and questions that no longer apply.
  const activeFactKeys = staffFactTargets.map(target => target.key).sort().join('|');
  React.useEffect(() => {
    const allowed = new Set(activeFactKeys ? activeFactKeys.split('|') : []);
    setStaffFacts(current => pruneRecordByKeys(current, allowed));
    setHistoryQuestions(current => pruneRecordByKeys(current, allowed));
  }, [activeFactKeys, setStaffFacts, setHistoryQuestions]);

  const { copyToClipboard, downloadLetter } = useLetterExportActions();
  const {
    validationErrors,
    setValidationErrors,
    validationWarnings,
    setValidationWarnings,
    getStepValidation,
    validateCurrentStep,
    canProceed,
    renderValidationMessages,
    buildStepStatuses,
  } = useWizardValidation({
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
    requirePriorSteps: disputeCycleId !== null,
    itemNames: Object.fromEntries(negativeItems.map(item => [item.id, item.creditor_name])),
    onBackToItems: () => setCurrentStep(2),
    needsReason: itemId => {
      const item = negativeItems.find(candidate => candidate.id === itemId);
      return !item || needsStaffReason({
        generationMethod, effectiveSummary: aiAnalysisSummary, selectedMethodology, strategies: methodologies, targetRecipient, disputeRound,
      }, item);
    },
    recipientBlocker: companyLetterBlocker({
      targetRecipient, methodologies, selectedMethodology,
      selected: selectedForStrategy({ negativeItems, selectedItems, personalInfoItems, selectedPersonalItems, inquiryItems, selectedInquiryItems }),
    }),
  });

  const clearCycle = React.useCallback(() => {
    setDisputeCycleId(null);
    setItemBureaus(undefined);
  }, []);

  /** Choosing a client by hand leaves the round list behind. */
  const handleSelectClient = React.useCallback((client: Client) => {
    clearCycle();
    setPrefillNotices([]);
    selectClientResettingItems(client);
  }, [clearCycle, selectClientResettingItems]);

  /**
   * Selects the cycle's client, waits for its items to load (a load that finishes later keeps the
   * selection, because the loaded-client ref is then already set), and only then preselects.
   */
  const preselectFromCycle = React.useCallback(async (cycle: PrefillCycle) => {
    const client: Client = cycle.client
      ? { ...cycle.client, status: cycle.client.status ?? 'active' }
      : { id: cycle.clientId, first_name: null, last_name: null, email: null, phone: null, status: 'active' };
    clearCycle();
    selectClientResettingItems(client);
    if (!(await fetchNegativeItems(client.id))) {
      // Without the client's items nothing can be checked, so nothing is preselected.
      setPrefillNotices([PREFILL_UNAVAILABLE]);
      return;
    }
    setPendingCycle(cycle);
  }, [clearCycle, fetchNegativeItems, selectClientResettingItems]);

  React.useEffect(() => {
    if (!pendingCycle) return;
    setPendingCycle(null);
    const plan = planCyclePrefill(pendingCycle, negativeItems, itemAppearsOnBureau, personalInfoItems, inquiryItems);
    setShowDraftRecovery(false);
    setPrefillNotices(plan.notices);
    if (plan.selectedItems.length + plan.selectedPersonalItems.length + plan.selectedInquiryItems.length === 0) {
      // An agency entry has no items of its own: keep the agency and let staff choose what it covers.
      if (plan.selectedBureaus.length > 0) setSelectedBureaus(plan.selectedBureaus);
      else setPrefillNotices([...plan.notices, 'Nothing in this round list can be sent now. Choose items to dispute.']);
      setCurrentStep(2);
      return;
    }
    // The round's reasons are staff-chosen per item, which template mode sends as written.
    setGenerationMethod('template');
    setItemDisputeInstructions(new Map());
    for (const reason of plan.reasons) {
      updateItemInstruction(reason.itemId, 'custom', reason.reasonText);
      updateItemCustomReasonCode(reason.itemId, reason.reasonCode);
    }
    setSelectedItems(plan.selectedItems);
    setSelectedPersonalItems(plan.selectedPersonalItems);
    setSelectedInquiryItems(plan.selectedInquiryItems);
    setSelectedBureaus(plan.selectedBureaus);
    setSelectedEvidenceIds(plan.selectedEvidenceIds);
    // Letters go out as round 1-3; a later round list number is left for staff to map (owner's call).
    if (pendingCycle.cycleNumber && pendingCycle.cycleNumber <= 3) {
      setDisputeRound(pendingCycle.cycleNumber);
    } else if (pendingCycle.cycleNumber) {
      setPrefillNotices([...plan.notices, `Round list ${pendingCycle.cycleNumber}: choose the round (1-3) for these letters`]);
    }
    setItemBureaus(plan.itemBureaus);
    setDisputeCycleId(pendingCycle.id);
    setCurrentStep(3);
  }, [
    pendingCycle, negativeItems, personalInfoItems, inquiryItems, setSelectedPersonalItems, setSelectedInquiryItems, setShowDraftRecovery, setCurrentStep, setGenerationMethod, setItemDisputeInstructions,
    updateItemInstruction, updateItemCustomReasonCode, setSelectedItems, setSelectedBureaus, setSelectedEvidenceIds, setDisputeRound,
  ]);

  const applyPrefill = React.useCallback((cycle: PrefillCycle) => { void preselectFromCycle(cycle); }, [preselectFromCycle]);
  const onPrefillUnavailable = React.useCallback((message: string) => setPrefillNotices([message]), []);

  /** `?client=&bureau=`: the checklist's "Start factual dispute". Items are still chosen by staff. */
  const applyBureauPrefill = React.useCallback(async (client: PrefillCycleClient, bureau: string) => {
    clearCycle();
    selectClientResettingItems({ ...client, status: client.status ?? 'active' });
    setSelectedBureaus([bureau]);
    if (!(await fetchNegativeItems(client.id))) {
      setPrefillNotices([PREFILL_CLIENT_UNAVAILABLE]);
      return;
    }
    setShowDraftRecovery(false);
    setCurrentStep(2);
  }, [clearCycle, selectClientResettingItems, setSelectedBureaus, fetchNegativeItems, setShowDraftRecovery, setCurrentStep]);

  useWizardInitialLoad({ fetchClients, fetchReasonCodes, fetchMethodologies, prefill, applyPrefill, applyBureauPrefill, onPrefillUnavailable });

  useSelectedClientDataLoad({
    selectedClientId: selectedClient?.id,
    selectedReportId,
    fetchNegativeItems,
    fetchDiscrepancies,
    fetchTriage,
    fetchEvidence,
  });

  useWizardKeyboardNavigation({ currentStep, maxSteps, validationErrors, setCurrentStep });

  const value: WizardContextValue = {
    currentStep, setCurrentStep, maxSteps, reviewStepId,
    clients, setClients, selectedClient, setSelectedClient, clientSearch, setClientSearch, loadingClients, setLoadingClients, clientsError, setClientsError,
    negativeItems, setNegativeItems, selectedItems, setSelectedItems, personalInfoItems, setPersonalInfoItems,
    selectedPersonalItems, setSelectedPersonalItems, inquiryItems, setInquiryItems, selectedInquiryItems, setSelectedInquiryItems,
    activeTab, setActiveTab, loadingItems, setLoadingItems, creditReports, setCreditReports, selectedReportId, setSelectedReportId, itemDisputeInstructions, setItemDisputeInstructions,
    disputeRound, setDisputeRound, targetRecipient, setTargetRecipient, priorDisputeId, setPriorDisputeId, selectedBureaus, setSelectedBureaus,
    generationMethod, setGenerationMethod, combineItemsPerBureau, setCombineItemsPerBureau, requestManualReview, setRequestManualReview,
    methodologies, setMethodologies, selectedMethodology, setSelectedMethodology, recommendedMethodology, setRecommendedMethodology, loadingMethodologies, setLoadingMethodologies, methodologiesFailed,
    aiAnalysisResults, setAiAnalysisResults, aiAnalysisSummary, setAiAnalysisSummary, analyzingItems, setAnalyzingItems,
    analysisProgress, setAnalysisProgress, analysisTotalItems, setAnalysisTotalItems, estimatedTimeRemaining, setEstimatedTimeRemaining,
    autoSelecting, setAutoSelecting, autoSelectSummary, setAutoSelectSummary,
    failedAnalysisItems, setFailedAnalysisItems, analysisRetryCount, setAnalysisRetryCount,
    discrepancySummary, setDiscrepancySummary, loadingDiscrepancies, setLoadingDiscrepancies,
    triageQuickActions, setTriageQuickActions, historicalRecommendations,
    evidenceDocuments, setEvidenceDocuments, selectedEvidenceIds, setSelectedEvidenceIds, loadingEvidence, setLoadingEvidence,
    showEvidenceUploadModal, setShowEvidenceUploadModal,
    validationErrors, setValidationErrors, validationWarnings, setValidationWarnings,
    highRiskClaims, readyItemCount, requestingConfirmationKey, requestClientConfirmation, refreshClientConfirmation,
    operationError, setOperationError, showErrorModal, setShowErrorModal,
    showDraftRecovery, setShowDraftRecovery, draftMetadata, setDraftMetadata,
     selectedReasonCodes, setSelectedReasonCodes, selectedDisputeType,
     recipientAddress, setRecipientAddress, dunningNoticeDate, setDunningNoticeDate, staffFacts, setStaffFacts, historyQuestions, staffFactTargets,
    generatedLetters, setGeneratedLetters, generating, setGenerating, generationProgress, setGenerationProgress,
    trackingNumbersByLetter, setTrackingNumbersByLetter, submissionMethodsByLetter, setSubmissionMethodsByLetter, bulkSendDate, setBulkSendDate, markingAsSent, setMarkingAsSent, bulkSentSuccess, setBulkSentSuccess, sentLetterIds,
    fetchClients, fetchNegativeItems, keepLoadedItems, fetchDiscrepancies, fetchTriage, fetchEvidence, fetchMethodologies, fetchReasonCodes,
    analyzeItemsWithAI, autoSelectDisputableItems, generateLetters, generationFailure, handleSelectClient, handleToggleItem, handleToggleBureau,
    handleUploadEvidence, handleRemoveEvidence, handleBulkMarkAsSent,
    validateCurrentStep, canProceed, getStepValidation, updateItemInstruction, updateItemCustomReasonCode, getInstructionText, copyToClipboard, downloadLetter,
    buildStepStatuses, handleStepClick, renderValidationMessages, wizardDraft, reasonCodes, customReason,
    disputeCycleId, prefillNotices, dismissPrefillNotices, preselectFromCycle,
  };

  return <WizardContext.Provider value={value}>{children}</WizardContext.Provider>;
}
