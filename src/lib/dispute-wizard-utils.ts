import { isSecondaryBureauId } from '@/lib/typed-dispute-items';
import { WIZARD_REASON_PRESETS } from '@/lib/dispute-reason-codes';
// Utility functions extracted from Dispute Wizard component
// These are pure functions that can be tested independently

// Type definitions
export interface NegativeItem {
  id: string;
  creditor_name: string;
  bureau?: string;
  item_type?: string;
  on_transunion?: boolean;
  on_experian?: boolean;
  on_equifax?: boolean;
  bureaus?: string[];
}

export interface ItemDisputeInstruction {
  itemId: string;
  instructionType: 'preset' | 'custom';
  presetCode?: string;
  customText?: string;
}

export interface PresetDisputeInstruction {
  code: string;
  label: string;
  description: string;
  category: 'factual' | 'situational' | 'ownership_claim' | 'custom';
}

export interface StepStatus {
  stepId: number;
  isComplete: boolean;
  hasErrors: boolean;
  hasWarnings: boolean;
  isCurrentStep: boolean;
}

// Constants
// Derived from the one reason-code registry; add or change a code there.
export const PRESET_DISPUTE_INSTRUCTIONS: PresetDisputeInstruction[] = WIZARD_REASON_PRESETS.map(preset => ({ ...preset }));

// Utility Functions

/**
 * Check if a negative item appears on a specific bureau
 * Uses the new per-bureau boolean fields, with fallback to explicit legacy bureau data only
 */
export function itemAppearsOnBureau(item: NegativeItem, bureau: string): boolean {
  const bureauLower = bureau.toLowerCase();
  // Items are not tracked per secondary consumer reporting agency: every item is in scope for one.
  if (isSecondaryBureauId(bureauLower)) return true;

  // First, check the new per-bureau boolean fields
  if (bureauLower === 'transunion' && item.on_transunion !== undefined) {
    return item.on_transunion;
  }
  if (bureauLower === 'experian' && item.on_experian !== undefined) {
    return item.on_experian;
  }
  if (bureauLower === 'equifax' && item.on_equifax !== undefined) {
    return item.on_equifax;
  }

  // Check the bureaus array if available
  if (item.bureaus && item.bureaus.length > 0) {
    return item.bureaus.includes(bureauLower);
  }

  // Fallback to explicit legacy bureau field only
  return item.bureau?.toLowerCase() === bureauLower;
}

/**
 * Format item type from snake_case to Title Case
 * Example: "charge_off" -> "Charge Off"
 */
export function formatItemType(type: string): string {
  return type.split('_').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

/**
 * Format personal info type with proper capitalization
 * Example: "date_of_birth" -> "Date Of Birth"
 */
export function formatPersonalInfoType(type: string): string {
  return type.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

/**
 * Format cents to currency
 * Example: 123456 -> "$1,234.56"
 */
export function formatCurrency(cents: number | null | undefined): string {
  if (!cents) return '—';
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
  }).format(cents / 100);
}

/**
 * Get the dispute instruction text for an item
 */
export function getInstructionText(
  itemId: string,
  instructions: Map<string, ItemDisputeInstruction>
): string {
  const instruction = instructions.get(itemId);
  if (!instruction) return '';
  if (instruction.instructionType === 'custom') return instruction.customText || '';
  const preset = PRESET_DISPUTE_INSTRUCTIONS.find(p => p.code === instruction.presetCode);
  return preset?.description || '';
}

/**
 * Get recommended methodology based on selected items and dispute round
 */
export function getRecommendedMethodologyForItems(
  selectedItemIds: string[],
  allItems: NegativeItem[],
  disputeRound: number
): string | null {
  if (selectedItemIds.length === 0) return null;

  // Check if any item is a collection - recommend debt_validation
  const hasCollection = allItems
    .filter(i => selectedItemIds.includes(i.id))
    .some(i => i.item_type === 'collection');

  if (hasCollection && disputeRound === 1) {
    return 'debt_validation';
  }

  // For round 2+, recommend method_of_verification
  if (disputeRound >= 2) {
    return 'method_of_verification';
  }

  return 'factual';
}

/**
 * Build step statuses for progress bar
 */
export function buildStepStatuses(
  currentStep: number,
  selectedClient: unknown,
  selectedItemsCount: number,
  selectedBureausCount: number,
  generatedLettersCount: number,
  validationErrors: Record<number, string[]>,
  validationWarnings: Record<number, string[]>
): StepStatus[] {
  const steps = [
    { id: 1, name: 'Client' },
    { id: 2, name: 'Items' },
    { id: 3, name: 'Configure' },
    { id: 4, name: 'Review' },
  ];

  return steps.map((step) => {
    const stepErrors = validationErrors[step.id] || [];
    const stepWarnings = validationWarnings[step.id] || [];
    const isComplete =
      (step.id === 1 && selectedClient !== null) ||
      (step.id === 2 && selectedItemsCount > 0) ||
      (step.id === 3 && selectedBureausCount > 0) ||
      (step.id === 4 && generatedLettersCount > 0);

    return {
      stepId: step.id,
      isComplete,
      hasErrors: stepErrors.length > 0,
      hasWarnings: stepWarnings.length > 0,
      isCurrentStep: currentStep === step.id,
    };
  });
}
