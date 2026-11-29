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
    if (newest.reviewStatus === 'rejected') return 'rejected';
  }
  const asked = openRequests.some((request) => request.kind === 'upload_document' && request.documentType === type);
  return asked ? 'requested' : 'missing';
}

/** The signed agreement row: signed counts as accepted, one out for signature as requested. */
export function agreementDocumentStatus(agreementStatuses: ReadonlyArray<string | null>): RequiredDocStatus {
  if (agreementStatuses.includes('signed')) return 'accepted';
  if (agreementStatuses.includes('pending')) return 'requested';
  return 'missing';
}

/** Dispute statuses that never count as a sent round: unsent work and disputes taken back (as the re-import rules). */
const NOT_SENT_STATUSES = ['draft', 'ready', 'withdrawn', 'cancelled'];

/** The latest sent round of a client's disputes, for the active-stage steps. A dispute with no round is round 1. */
export function latestRoundFacts(disputes: Array<{
  round: number | null;
  status: string | null;
  sentAt: Date | null;
  responseReceivedAt: Date | null;
}>): { roundsSent: number; latestRoundAllResponded: boolean; latestRoundFirstSentAt: Date | null } {
  const sent = disputes.filter((dispute) => dispute.sentAt && !(dispute.status && NOT_SENT_STATUSES.includes(dispute.status)));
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
