import { getMethodology } from '@/lib/dispute-config-loader';
import { deriveTargetRecipient } from '@/lib/dispute-policy-decision';
import { BUREAU_STRATEGY_ERROR, isNonBureauMethodology } from '@/lib/non-bureau-dispute';

/**
 * Why a creditor or collector strategy may not go to the recipient this request resolves to (the routes answer 400),
 * or null. Who a strategy may go to is its `target_recipients` in config/dispute-strategies.yaml. The strategy is a
 * methodology, or a dispute type that means one.
 */
export function companyStrategyRefusal(request: {
  methodology?: string | null;
  disputeType?: string | null;
  targetRecipient?: string | null;
  escalationPath?: string | null;
}): string | null {
  const disputeType = request.disputeType === 'direct_creditor' ? 'direct_dispute' : request.disputeType;
  const key = [request.methodology, disputeType].find(isNonBureauMethodology);
  if (!key) return null;
  const recipient = deriveTargetRecipient(request);
  if (recipient === 'bureau' || recipient === 'cfpb') return BUREAU_STRATEGY_ERROR;
  const strategy = getMethodology(key);
  if (!strategy) return null;
  const allowed: readonly string[] = strategy.target_recipients;
  if (allowed.includes(recipient) || (recipient === 'furnisher' && allowed.includes('creditor'))) return null;
  return `The ${strategy.name} strategy cannot be sent to a ${recipient === 'collector' ? 'collector' : 'creditor'}. Choose a strategy that suits this company, or change who the letter goes to.`;
}

/**
 * Why a goodwill letter may not be written for these accounts (the routes answer 400), or null. The item types are the
 * stored ones, never what the request says.
 */
export function goodwillCollectionRefusal(
  request: { methodology?: string | null; disputeType?: string | null },
  storedItemTypes: Array<string | null | undefined>,
): string | null {
  if (request.methodology !== 'goodwill' && request.disputeType !== 'goodwill') return null;
  return storedItemTypes.includes('collection') ? 'A goodwill letter cannot be written for a collection account. Choose another strategy.' : null;
}
