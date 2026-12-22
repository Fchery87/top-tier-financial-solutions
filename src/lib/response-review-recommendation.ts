import {
  buildEscalationPlan,
  type EscalationPlan,
} from '@/lib/dispute-automation';

export type ResponseReviewOutcome =
  | 'deleted'
  | 'updated'
  | 'verified'
  | 'no_response'
  | 'frivolous';

interface ResponseReviewRecommendationBase {
  title: string;
  detail: string;
}

export type ResponseReviewRecommendation =
  | (ResponseReviewRecommendationBase & { kind: 'close' })
  | (ResponseReviewRecommendationBase & { kind: 'refresh_item' })
  | (ResponseReviewRecommendationBase & { kind: 'no_further_action' })
  | (ResponseReviewRecommendationBase & {
    kind: 'create_next_draft';
    plan: EscalationPlan;
  });

export function getResponseReviewRecommendation(input: {
  outcome: ResponseReviewOutcome;
  currentRound: number;
  bureau: string;
  /** New Facts for the item; only a verified outcome uses them. */
  newFacts: string[];
  /** The letter went to a creditor or collector (`isCompanyDispute`), so no bureau draft follows from it. */
  companyLetter?: boolean;
}): ResponseReviewRecommendation {
  if (input.companyLetter && (input.outcome === 'verified' || input.outcome === 'no_response')) {
    return {
      kind: 'no_further_action',
      title: 'Follow up with the company',
      detail: 'This letter went to a creditor or collector, so no bureau draft follows from it. Follow up with the company, or start a new bureau dispute for the item.',
    };
  }
  switch (input.outcome) {
    case 'deleted':
      return {
        kind: 'close',
        title: 'Close this item',
        detail: 'The item was deleted. Close this dispute after confirming the reported change.',
      };
    case 'updated':
      return {
        kind: 'refresh_item',
        title: 'Refresh item facts',
        detail: 'The item changed. Review the refreshed report data before deciding whether another cycle is appropriate.',
      };
    case 'frivolous':
      return {
        kind: 'no_further_action',
        title: 'No automatic follow-up',
        detail: 'The response marked the dispute frivolous. Preserve the review record and decide any further action manually.',
      };
    case 'verified':
    case 'no_response': {
      const plan = input.outcome === 'verified'
        ? buildEscalationPlan({ currentRound: input.currentRound, trigger: 'verified', currentBureau: input.bureau, newFacts: input.newFacts })
        : buildEscalationPlan({ currentRound: input.currentRound, trigger: 'no_response', currentBureau: input.bureau });
      return {
        kind: 'create_next_draft',
        title: `Create Round ${plan.nextRound} draft`,
        detail: plan.customReason,
        plan,
      };
    }
    default: {
      const exhaustiveOutcome: never = input.outcome;
      return exhaustiveOutcome;
    }
  }
}
