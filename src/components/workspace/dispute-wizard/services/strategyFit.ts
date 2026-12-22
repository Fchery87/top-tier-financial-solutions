import { isNonBureauMethodology } from '@/lib/non-bureau-dispute';
import type { DisputeItemKind, Methodology, NegativeItem, TargetRecipient } from '../types';

/**
 * Which strategies fit which recipient, read from each strategy's `target_recipients` in
 * config/dispute-strategies.yaml. A CFPB complaint is about the bureau's handling, so it follows the bureau.
 */
export function isCompanyRecipient(recipient: TargetRecipient): boolean {
  return recipient === 'creditor' || recipient === 'collector';
}

const toCreditor = (strategy: Methodology) => strategy.targetRecipients.some(value => value === 'creditor' || value === 'furnisher');
const toCollector = (strategy: Methodology) => strategy.targetRecipients.includes('collector');

/** A bureau strategy depends on the round; a creditor or collector letter does not. */
export function strategyFits(strategy: Methodology, recipient: TargetRecipient, round: number): boolean {
  if (isCompanyRecipient(recipient)) return toCreditor(strategy) || toCollector(strategy);
  return strategy.targetRecipients.includes('bureau') && strategy.roundRange.includes(round);
}

/** Who a creditor or collector strategy is sent to. One that fits both goes to the collector only for collections. */
export function companyRecipientFor(strategy: Methodology, selected: NegativeItem[]): 'creditor' | 'collector' {
  if (!toCollector(strategy)) return 'creditor';
  if (!toCreditor(strategy)) return 'collector';
  return selected.length > 0 && selected.every(item => item.item_type === 'collection') ? 'collector' : 'creditor';
}

/** An AI recommendation applies to a bureau letter only: for a company letter the staff choice sets the recipient. */
export function recommendationFits(
  code: string,
  recipient: TargetRecipient,
  round: number,
  strategies: Methodology[] = [],
): boolean {
  if (isCompanyRecipient(recipient)) return false;
  const strategy = strategies.find(entry => entry.code === code);
  return strategy ? strategyFits(strategy, recipient, round) : !isNonBureauMethodology(code);
}

/**
 * Who one item's creditor or collector letter goes to, or null when the strategy does not suit the item: a
 * collector-only strategy is for collections, a creditor-only one for other accounts, and one that fits both goes to
 * the collector for a collection and otherwise to the creditor.
 */
export function companyRecipientForItem(strategy: Methodology, kind: DisputeItemKind, itemType?: string): 'creditor' | 'collector' | null {
  if (kind === 'personal_info') return null;
  if (kind === 'inquiry') return toCreditor(strategy) && toCollector(strategy) ? 'creditor' : null;
  const collection = itemType === 'collection';
  if (!toCreditor(strategy)) return collection ? 'collector' : null;
  if (!toCollector(strategy)) return collection ? null : 'creditor';
  return collection ? 'collector' : 'creditor';
}

export interface SelectedForStrategy {
  kind: DisputeItemKind;
  name: string;
  itemType?: string;
}

/** The selected items as the strategy rule reads them. */
export function selectedForStrategy(selection: {
  negativeItems?: NegativeItem[];
  selectedItems?: string[];
  personalInfoItems?: Array<{ id: string; value: string }>;
  selectedPersonalItems?: string[];
  inquiryItems?: Array<{ id: string; creditor_name: string }>;
  selectedInquiryItems?: string[];
}): SelectedForStrategy[] {
  return [
    ...(selection.negativeItems ?? []).filter(item => selection.selectedItems?.includes(item.id))
      .map(item => ({ kind: 'tradeline' as const, name: item.creditor_name, itemType: item.item_type })),
    ...(selection.personalInfoItems ?? []).filter(item => selection.selectedPersonalItems?.includes(item.id))
      .map(item => ({ kind: 'personal_info' as const, name: item.value })),
    ...(selection.inquiryItems ?? []).filter(item => selection.selectedInquiryItems?.includes(item.id))
      .map(item => ({ kind: 'inquiry' as const, name: item.creditor_name })),
  ];
}

function unsuitedReason(strategy: Methodology, item: SelectedForStrategy): string {
  if (item.kind === 'personal_info') return 'personal information is disputed with the credit bureaus';
  if (item.kind === 'inquiry') return `an inquiry is not an account that ${strategy.name} covers`;
  return item.itemType === 'collection'
    ? `it is a collection account, and ${strategy.name} goes to a creditor`
    : `it is not a collection account, and ${strategy.name} goes to a collector`;
}

/** What to tell staff about the selected items a creditor or collector strategy gets no letter for. */
export function unsuitedItems(strategy: Methodology | undefined, selected: SelectedForStrategy[]): { notices: string[]; noneSuit: boolean } {
  if (!strategy) return { notices: [], noneSuit: false };
  const unsuited = selected.filter(item => !companyRecipientForItem(strategy, item.kind, item.itemType));
  return {
    notices: unsuited.map(item => `No letter will be made for ${item.name}: ${unsuitedReason(strategy, item)}.`),
    noneSuit: selected.length > 0 && unsuited.length === selected.length,
  };
}

/** The strategy a letter is written with: an AI recommendation replaces the choice only when it fits a bureau letter. */
export function methodologyUsed(input: {
  generationMethod: string;
  recommended?: string;
  selected: string;
  recipient: TargetRecipient;
  round: number;
  strategies?: Methodology[];
}): string {
  const recommended = input.generationMethod === 'ai' ? input.recommended : undefined;
  return recommended && recommendationFits(recommended, input.recipient, input.round, input.strategies)
    ? recommended
    : input.selected;
}

/** Why the Configure step cannot generate a creditor or collector letter, or null. */
export function companyLetterBlocker(input: {
  targetRecipient: TargetRecipient;
  methodologies: Methodology[];
  selectedMethodology: string;
  selected: SelectedForStrategy[];
}): string | null {
  if (!isCompanyRecipient(input.targetRecipient)) return null;
  if (input.methodologies.length === 0) return 'The dispute strategies have not loaded, so a creditor or collector letter cannot be generated yet';
  const { notices, noneSuit } = unsuitedItems(input.methodologies.find(entry => entry.code === input.selectedMethodology), input.selected);
  return noneSuit ? notices.join(' ') : null;
}
