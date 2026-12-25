import { roundLetters } from '@/lib/dispute-policy-decision';
import { isSentDispute } from '@/lib/client-requests/sent-disputes';
import { REIMPORT_MAX_AGE_DAYS } from '@/lib/client-requests/rules';
import { stageGroupFor, type EngagementLifecycleStage } from '@/lib/client-workspace/stages';

export interface StageStepFacts {
  stage: EngagementLifecycleStage | null;
  firstDisputePackageSubmitted: boolean;
  reportsImported: number;
  roundsSent: number;
  latestRoundAllResponded: boolean;
  reportAfterLatestRound: boolean;
}

export interface StageStep { key: string; label: string; done: boolean }

/**
 * The internal steps for the engagement's current stage, each derived from data so the list cannot drift from reality.
 * Lead, consultation and agreement stages have none (the Compliance Gate list covers them), and neither do completed ones.
 */
export function stageSteps(facts: StageStepFacts): StageStep[] {
  if (!facts.stage) return [];
  const group = stageGroupFor(facts.stage);
  if (group === 'onboarding') {
    return [
      { key: 'report_imported', label: 'Credit report imported', done: facts.reportsImported > 0 },
      { key: 'first_package', label: 'First dispute package submitted', done: facts.firstDisputePackageSubmitted },
    ];
  }
  if (group === 'active') {
    // Before any round is sent the steps describe round 1.
    const round = Math.max(facts.roundsSent, 1);
    return [
      { key: 'round_sent', label: `Round ${round} letters sent`, done: facts.roundsSent > 0 },
      { key: 'responses_in', label: `All round ${round} responses recorded`, done: facts.latestRoundAllResponded },
      { key: 'report_after_round', label: `New credit report after round ${round}`, done: facts.reportAfterLatestRound },
    ];
  }
  return [];
}

export type RequiredDocStatus = 'missing' | 'requested' | 'pending_review' | 'rejected' | 'accepted';
export type RequiredDocType = 'government_id' | 'proof_of_address';

interface DocumentFact { id?: string; documentType: string; reviewStatus: string; createdAt: Date | null }

/** Newest first by time, then by id, so equal or missing timestamps still give one newest document. */
function isNewer(candidate: DocumentFact, current: DocumentFact): boolean {
  const candidateTime = candidate.createdAt?.getTime() ?? 0;
  const currentTime = current.createdAt?.getTime() ?? 0;
  return candidateTime !== currentTime ? candidateTime > currentTime : (candidate.id ?? '') > (current.id ?? '');
}

/**
 * Where a required document stands. The newest document of the type decides: only an accepted one satisfies the
 * requirement, a waiting one is pending_review, a rejected one with no newer upload is rejected. With no document of
 * the type, an open (or escalated) upload request makes it requested; otherwise it is missing.
 * `openRequests` must hold only requests still waiting on the client.
 */
export function requiredDocumentStatus(
  type: RequiredDocType,
  documents: DocumentFact[],
  openRequests: Array<{ kind: string; documentType: string | null }>,
): RequiredDocStatus {
  const newest = documents
    .filter((document) => document.documentType === type)
    .reduce<DocumentFact | null>((best, document) => (!best || isNewer(document, best) ? document : best), null);
  if (newest) {
    if (newest.reviewStatus === 'accepted') return 'accepted';
    if (newest.reviewStatus === 'pending_review') return 'pending_review';
  }
  const asked = openRequests.some((request) => request.kind === 'upload_document' && request.documentType === type);
  // A rejection reopens the request for its type, so a rejected document that is already asked for again reads as requested.
  if (newest?.reviewStatus === 'rejected') return asked ? 'requested' : 'rejected';
  return asked ? 'requested' : 'missing';
}

/** The signed agreement row: signed counts as accepted, one out for signature as requested. */
export function agreementDocumentStatus(agreementStatuses: ReadonlyArray<string | null>): RequiredDocStatus {
  if (agreementStatuses.includes('signed')) return 'accepted';
  if (agreementStatuses.includes('pending')) return 'requested';
  return 'missing';
}

/** The latest sent round of a client's disputes, for the active-stage steps. A dispute with no round is round 1. */
export function latestRoundFacts(disputes: Array<{
  round: number | null;
  status: string | null;
  sentAt: Date | null;
  responseReceivedAt: Date | null;
  escalationPath?: string | null;
  disputeType?: string | null;
  methodology?: string | null;
  policyDecision?: string | null;
}>): { roundsSent: number; latestRoundAllResponded: boolean; latestRoundFirstSentAt: Date | null } {
  const sent = roundLetters(disputes.filter(isSentDispute));
  if (sent.length === 0) return { roundsSent: 0, latestRoundAllResponded: false, latestRoundFirstSentAt: null };
  const roundOf = (dispute: { round: number | null }) => dispute.round ?? 1;
  const roundsSent = Math.max(...sent.map(roundOf));
  const latest = sent.filter((dispute) => roundOf(dispute) === roundsSent);
  const firstSentAt = latest.reduce<Date | null>((min, dispute) => (!min || dispute.sentAt! < min ? dispute.sentAt : min), null);
  return {
    roundsSent,
    latestRoundAllResponded: latest.every((dispute) => dispute.responseReceivedAt !== null),
    latestRoundFirstSentAt: firstSentAt,
  };
}

interface EngagementRef { id: string; serviceType: string }

/**
 * The engagement whose steps the checklist shows: credit restoration over credit audit, then the newest opened, then the
 * larger id, so the choice never depends on query order.
 */
export function selectPrimaryEngagement<T extends EngagementRef & { openedAt: Date | null }>(engagements: readonly T[]): T | null {
  const rank = (engagement: T) => (engagement.serviceType === 'credit_restoration' ? 1 : 0);
  return engagements.reduce<T | null>((best, engagement) => {
    if (!best) return engagement;
    if (rank(engagement) !== rank(best)) return rank(engagement) > rank(best) ? engagement : best;
    const a = engagement.openedAt?.getTime() ?? 0;
    const b = best.openedAt?.getTime() ?? 0;
    if (a !== b) return a > b ? engagement : best;
    return engagement.id > best.id ? engagement : best;
  }, null);
}

/**
 * The client's disputes that belong to one engagement. Legacy disputes with no engagement belong to the client's one
 * active credit restoration engagement, as the re-import rules attribute them; with zero or several they are ignored.
 */
export function disputesForEngagement<T extends { serviceEngagementId: string | null }>(
  disputes: readonly T[],
  engagement: EngagementRef,
  activeRestorationCount: number,
): T[] {
  const adoptsLegacy = engagement.serviceType === 'credit_restoration' && activeRestorationCount === 1;
  return disputes.filter((dispute) => dispute.serviceEngagementId === engagement.id || (adoptsLegacy && dispute.serviceEngagementId === null));
}

export const STALE_ROUND_NOTE =
  `Latest round was sent more than ${REIMPORT_MAX_AGE_DAYS} days ago; no automatic re-import request will be opened. Ask the client for a new credit report manually.`;

/**
 * Whether staff must ask for a fresh report by hand: the reminder run never opens a re-import request for a round
 * first sent more than `REIMPORT_MAX_AGE_DAYS` ago, so with no report since and no open request nothing will.
 */
export function staleRoundNeedsManualReimport(input: {
  serviceType: string;
  latestRoundFirstSentAt: Date | null;
  reportAfterLatestRound: boolean;
  hasOpenReimportRequest: boolean;
  now: Date;
}): boolean {
  if (input.serviceType !== 'credit_restoration' || !input.latestRoundFirstSentAt) return false;
  if (input.reportAfterLatestRound || input.hasOpenReimportRequest) return false;
  return input.now.getTime() - input.latestRoundFirstSentAt.getTime() > REIMPORT_MAX_AGE_DAYS * 86400_000;
}
