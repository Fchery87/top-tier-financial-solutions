import { isNonBureauMethodology } from '@/lib/non-bureau-dispute';
import type { Methodology, NegativeItem, TargetRecipient } from '../types';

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
