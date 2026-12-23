import type {
  AIAnalysisResult,
  AIAnalysisSummary,
  DisputeItemKind,
  DisputeItemPayload,
  GenerationMethod,
  InquiryItem,
  Methodology,
  NegativeItem,
  PersonalInfoItem,
  TargetRecipient,
  RecipientAddress,
} from '../types';

export interface SelectedDisputeItemEntry {
  kind: DisputeItemKind;
  raw: NegativeItem | PersonalInfoItem | InquiryItem;
  payload: DisputeItemPayload;
}

export interface LetterGenerationBuilderInput {
  selectedClientId: string;
  negativeItems: NegativeItem[];
  selectedItems: string[];
  personalInfoItems: PersonalInfoItem[];
  selectedPersonalItems: string[];
  inquiryItems: InquiryItem[];
  selectedInquiryItems: string[];
  generationMethod: GenerationMethod;
  selectedReasonCodes: string[];
  effectiveAnalyses: AIAnalysisResult[];
  effectiveSummary: AIAnalysisSummary | null;
  selectedMethodology: string;
  strategies?: Methodology[];
  selectedBureaus: string[];
  targetRecipient: TargetRecipient;
  priorDisputeId?: string;
  selectedDisputeType: string;
  disputeRound: number;
  customReason: string;
  combineItemsPerBureau: boolean;
  selectedEvidenceIds: string[];
  requestManualReview: boolean;
  getInstructionText: (itemId: string) => string;
  hasItemInstruction: (itemId: string) => boolean;
  /** Template mode: the reason code the staff member chose for a tradeline, if any. */
  getItemReasonCode: (itemId: string) => string | null;
  itemAppearsOnBureau: (item: NegativeItem, bureau: string) => boolean;
  /** Item keys (see `disputeItemKey`) to leave out, such as items still awaiting client confirmation. */
  excludedItemKeys?: ReadonlySet<string>;
  /**
   * Round list prefill: the bureaus each round tradeline was added for. A listed item goes only to
   * those bureaus, and still only where it appears. Items not listed follow the normal rule.
   */
  itemBureaus?: Record<string, string[]>;
  /** Round list prefill: the dispute cycle the letters are generated from. */
  disputeCycleId?: string | null;
  recipientAddress?: RecipientAddress | null;
  /** The collection notice date as typed (YYYY-MM-DD), for debt-validation letters only. */
  dunningNoticeDate?: string;
  wrongField?: { field: string; reported: string; accurate: string };
  frivolousReason?: string;
  /** Structured bureau facts are scoped to the item they describe. */
  bureauTemplateFactsByItem?: Record<string, import('@/lib/bureau-letter-templates').BureauLetterFacts>;
}

export interface LetterGenerationRequestBody {
  clientId: string;
  disputeItems: DisputeItemPayload[];
  bureau: string;
  disputeType: string;
  round: number;
  targetRecipient: TargetRecipient;
  priorDisputeId?: string;
  reasonCodes: string[];
  customReason?: string;
  combineItems?: boolean;
  methodology: string;
  perItemInstructions?: Record<string, string>;
  /** Template mode makes no provider call. */
  generationMethod: GenerationMethod;
  metro2Violations?: string[];
  evidenceDocumentIds?: string[];
  requestManualReview: boolean;
  creditorName?: string;
  itemType?: string;
  amount?: number | null;
  disputeInstruction?: string;
  /** The round list (dispute cycle) the letter comes from; the server re-checks it. */
  disputeCycleId?: string;
  recipientAddress?: RecipientAddress;
  dunningNoticeDate?: string;
  wrongField?: { field: string; reported: string; accurate: string };
  frivolousReason?: string;
  bureauTemplateFacts?: import('@/lib/bureau-letter-templates').BureauLetterFacts;
  bureauTemplateFactsByItem?: Record<string, import('@/lib/bureau-letter-templates').BureauLetterFacts>;
}

export interface LetterGenerationRequestPlan {
  key: string;
  bureau: string;
  combined: boolean;
  itemKind?: DisputeItemKind;
  itemId: string;
  itemIds?: string[];
  items: DisputeItemPayload[];
  body: LetterGenerationRequestBody;
}

export interface LetterGenerationPayloadPlan {
  selectedDisputeItems: SelectedDisputeItemEntry[];
  reasonCodesToUse: string[];
  methodologyToUse: string;
  requests: LetterGenerationRequestPlan[];
}
