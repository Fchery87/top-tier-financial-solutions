import { Users, FileText, Target, CheckCircle } from 'lucide-react';
import { WIZARD_REASON_PRESETS } from '@/lib/dispute-reason-codes';
import type { HighRiskClaimType, ItemClaimConfirmation } from '@/lib/high-risk-claim-registry';

export interface Client {
  id: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  status: string;
}

export interface NegativeItem {
  id: string;
  creditor_name: string;
  original_creditor: string | null;
  account_number?: string | null;
  item_type: string;
  amount: number | null;
  date_reported: string | null;
  date_of_first_delinquency?: string | null;
  bureau: string | null;
  bureaus?: string[];
  on_transunion?: boolean;
  on_experian?: boolean;
  on_equifax?: boolean;
  transunion_date?: string | null;
  experian_date?: string | null;
  equifax_date?: string | null;
  transunion_status?: string | null;
  experian_status?: string | null;
  equifax_status?: string | null;
  account_type?: string | null;
  payment_history_grid?: Record<string, Record<string, string>> | null;
  risk_severity: string;
  recommended_action: string | null;
  /** `not_disputing` items stay visible but are never sent (the server refuses them too). */
  disposition?: string | null;
}

export interface PersonalInfoItem {
  id: string;
  bureau: string;
  type: string;
  value: string;
}

export interface InquiryItem {
  id: string;
  creditor_name: string;
  bureau: string | null;
  inquiry_date?: string | null;
  inquiry_type?: string | null;
  is_past_fcra_limit?: boolean | null;
  days_since_inquiry?: number | null;
}

export interface ItemDisputeInstruction {
  itemId: string;
  instructionType: 'preset' | 'custom';
  presetCode?: string;
  customText?: string;
  /** Required with a custom instruction: the reason code the staff member chose. */
  reasonCode?: string;
}

export interface ReasonCode {
  code: string;
  label: string;
  description: string;
  methodologyFit?: string[];
  strength?: string;
}

export interface DisputeType {
  code: string;
  label: string;
}

export interface TriageQuickAction {
  id: string;
  label: string;
  description: string;
  itemIds: string[];
  count: number;
  bureau?: string;
  itemType?: string;
}

export interface EvidenceDocument {
  id: string;
  file_name: string;
  file_type: string;
  file_url: string;
  created_at: string;
}

export interface Methodology {
  code: string;
  name: string;
  description: string;
  roundRange: number[];
  targetRecipients: string[];
  bestFor: string[];
  successIndicators: string[];
}

export interface AIAnalysisResult {
  itemId: string;
  creditorName: string;
  itemType: string;
  suggestedMethodology: string;
  autoReasonCodes: string[];
  metro2Violations: string[];
  fcraIssues: string[];
  confidence: number;
  analysisNotes: string;
}

export interface AIAnalysisSummary {
  itemCount: number;
  recommendedMethodology: string;
  allReasonCodes: string[];
  recommendedReasonCodes?: string[];
  allMetro2Violations: string[];
  allFcraIssues: string[];
  averageConfidence: number;
  analysisNotes: string;
}

export type DisputeItemKind = 'tradeline' | 'personal_info' | 'inquiry';

export interface DisputeItemPayload {
  id: string;
  kind: DisputeItemKind;
  bureau?: string | null;
  creditorName?: string;
  originalCreditor?: string | null;
  accountNumber?: string | null;
  itemType?: string;
  amount?: number | null;
  value?: string;
  inquiryDate?: string | null;
  inquiryType?: string | null;
  isPastFcraLimit?: boolean | null;
  daysSinceInquiry?: number | null;
  riskSeverity?: string | null;
}

/**
 * One high-risk claim on one selected item, and where the client's confirmation
 * of it stands. `confirmation` comes from the evidence-packets GET; `loading`
 * is true until that answer arrives.
 */
export interface HighRiskItemClaim {
  key: string;
  itemKind: DisputeItemKind;
  itemId: string;
  itemLabel: string;
  /** Bureau code, or several joined by commas for a tradeline on more than one bureau. */
  bureau: string | null;
  claimType: HighRiskClaimType;
  confirmation: ItemClaimConfirmation;
  loading?: boolean;
}

export interface GeneratedLetter {
  id: string;
  bureau: string;
  itemId: string;
  itemIds?: string[];
  items?: DisputeItemPayload[];
  itemKind?: DisputeItemKind;
  content: string;
  combined: boolean;
  revision?: number;
  librarySelection?: unknown;
  /** Set when AI generation failed and the server used a template letter. */
  generationNotice?: string | null;
}

export type ItemTab = 'tradelines' | 'personal' | 'inquiries';
export type TargetRecipient = 'bureau' | 'creditor' | 'collector' | 'cfpb';
export interface RecipientAddress {
  normalizedName: string;
  entityType: 'furnisher' | 'collector';
  street: string;
  city: string;
  state: string;
  zip: string;
  notes?: string | null;
}
export type GenerationMethod = 'ai' | 'template';
export type AnalysisAggressiveness = 'conservative' | 'balanced' | 'aggressive';

// Derived from the one reason-code registry; add or change a code there.
export const PRESET_DISPUTE_INSTRUCTIONS = WIZARD_REASON_PRESETS.map(preset => ({ ...preset }));

export const WIZARD_STEPS = [
  { id: 1, name: 'Client', icon: Users },
  { id: 2, name: 'Items', icon: FileText },
  { id: 3, name: 'Configure', icon: Target },
  { id: 4, name: 'Review', icon: CheckCircle },
];

export const BUREAUS = [
  { code: 'transunion', label: 'TransUnion' },
  { code: 'experian', label: 'Experian' },
  { code: 'equifax', label: 'Equifax' },
];

// Secondary consumer reporting agencies. Items are not tracked per secondary CRA,
// so disputes sent to them cover every selected item.
export const SECONDARY_BUREAUS = [
  { code: 'lexisnexis', label: 'LexisNexis' },
  { code: 'innovis', label: 'Innovis' },
  { code: 'chexsystems', label: 'ChexSystems' },
  { code: 'ews', label: 'Early Warning Services' },
];

export function isSecondaryBureau(bureau: string): boolean {
  return SECONDARY_BUREAUS.some(b => b.code === bureau.toLowerCase());
}

export function itemAppearsOnBureau(item: NegativeItem, bureau: string): boolean {
  const bureauLower = bureau.toLowerCase();
  // Secondary CRAs aggregate from furnishers, not from big-3 tradeline data;
  // every selected item is in scope for a secondary-agency dispute.
  if (isSecondaryBureau(bureauLower)) return true;
  if (bureauLower === 'transunion' && item.on_transunion !== undefined) return item.on_transunion;
  if (bureauLower === 'experian' && item.on_experian !== undefined) return item.on_experian;
  if (bureauLower === 'equifax' && item.on_equifax !== undefined) return item.on_equifax;
  if (item.bureaus && item.bureaus.length > 0) return item.bureaus.includes(bureauLower);
  return item.bureau?.toLowerCase() === bureauLower;
}

export function formatPersonalInfoType(type: string) {
  return type.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

