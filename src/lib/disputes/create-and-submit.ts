import { NextResponse } from 'next/server';
import { db } from '@/db/client';
import { disputes } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { evaluateComplianceGateAction } from '@/lib/compliance-gate';
import { syncComplianceGateStatus } from '@/lib/compliance-gate-sync';
import { evaluateCancellationWindowAction } from '@/lib/cancellation-window-policy';
import {
  DisputeEngagementRefusedError,
  persistGeneratedDisputeDraft,
  type PersistedDisputeDraft,
  type PersistGeneratedDisputeDraftInput,
} from '@/lib/dispute-draft-generator';
import {
  ENGAGEMENT_NOT_ACTIVE_CODE,
  engagementWrongServiceResponse,
  resolveSubmissionEngagement,
} from '@/lib/engagement-active';
import { recordFirstDisputePackage, type FirstPackageResult } from '@/lib/disputes/first-dispute-package';

/** Refusal of a submission: the Compliance Gate is not cleared or the Cancellation Window is still open (HTTP 409). */
export class SubmissionRefusedError extends Error {
  constructor(
    readonly code: 'COMPLIANCE_GATE_BLOCKED' | 'CANCELLATION_WINDOW_OPEN',
    readonly blockers: string[],
    message: string,
  ) {
    super(message);
  }
}

/** A dispute was asked to be created in a state only the submission gate may set (HTTP 400). */
export class DisputeCreationRefusedError extends Error {}

/** Maps the typed refusals of this module to the response a route sends; null for any other error. */
export function disputeRefusalResponse(error: unknown): NextResponse | null {
  if (error instanceof DisputeEngagementRefusedError) return error.response;
  if (error instanceof SubmissionRefusedError) {
    return NextResponse.json(
      { error: error.message, code: error.code, blocking_checks: error.blockers },
      { status: 409 },
    );
  }
  if (error instanceof DisputeCreationRefusedError) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
  return null;
}

/**
 * The only way a dispute row is created or regenerated. Drafting is allowed during the Cancellation Window (it is
 * internal preparation); only a draft or ready status may be written here, and the dispute is tied to the client's
 * credit restoration engagement (the named one, else the sole active one).
 */
export async function createDisputeDraft(
  input: PersistGeneratedDisputeDraftInput,
): Promise<PersistedDisputeDraft> {
  const drafting = evaluateCancellationWindowAction({ inCancellationWindow: true, action: 'draft_dispute_letter' });
  if (!drafting.allowed) throw new DisputeCreationRefusedError(drafting.reason ?? 'Drafting is not allowed');

  if (input.status && input.status !== 'draft' && input.status !== 'ready') {
    throw new DisputeCreationRefusedError('Disputes are created as drafts; mark them sent through the submission gate');
  }
  if (input.lockEngagement) {
    throw new DisputeCreationRefusedError('Disputes cannot be created already sent');
  }

  if (input.serviceEngagementId) {
    const refusal = await engagementWrongServiceResponse(input.serviceEngagementId, input.clientId);
    if (refusal) throw new DisputeEngagementRefusedError(refusal);
  }

  // persistGeneratedDisputeDraft binds the named engagement, the stored one on a regeneration, else the client's sole
  // active credit restoration engagement, and reports which one it wrote.
  return persistGeneratedDisputeDraft(input);
}

export interface SubmitDisputeInput {
  dispute: { id: string; clientId: string; serviceEngagementId: string | null; sentAt: Date | null };
  /** The columns the route computed for this update (status, sentAt, tracking, deadlines, history...). */
  updateData: Record<string, unknown>;
  actorUserId: string | null;
}

export interface SubmitDisputeResult {
  serviceEngagementId: string;
  firstPackage: FirstPackageResult;
}

/**
 * Marks a dispute sent. Refuses (typed errors, HTTP 409) when there is no active credit restoration engagement, when the
 * Compliance Gate is not cleared, or while the Cancellation Window is open. On success, in ONE transaction that holds
 * the engagement row FOR UPDATE: records the `first_dispute_package_submitted` event once for the engagement (occurredAt
 * is the dispute's sentAt) and writes the dispute update. Callers must have validated Submission Tracking.
 */
export async function submitDispute(input: SubmitDisputeInput): Promise<SubmitDisputeResult> {
  const { dispute, updateData } = input;
  const resolved = await resolveSubmissionEngagement(dispute.serviceEngagementId, dispute.clientId);
  if (resolved.response) throw new DisputeEngagementRefusedError(resolved.response);
  const engagementId = resolved.engagementId;

  const gate = await syncComplianceGateStatus(engagementId);
  if (!gate) {
    throw new DisputeEngagementRefusedError(NextResponse.json(
      { error: 'The service engagement is not active', code: ENGAGEMENT_NOT_ACTIVE_CODE },
      { status: 409 },
    ));
  }
  const windowDecision = evaluateCancellationWindowAction({
    inCancellationWindow: gate.inCancellationWindow,
    action: 'submit_dispute',
  });
  if (!windowDecision.allowed) {
    throw new SubmissionRefusedError(
      'CANCELLATION_WINDOW_OPEN',
      ['cancellation_window_complete'],
      'The Cancellation Window is still open; a dispute cannot be sent yet',
    );
  }
  const gateDecision = evaluateComplianceGateAction({ records: gate.records, action: 'submit_dispute' });
  if (!gateDecision.allowed) {
    throw new SubmissionRefusedError(
      'COMPLIANCE_GATE_BLOCKED',
      gateDecision.blockingChecks,
      'Compliance Gate must pass before a dispute is sent',
    );
  }

  const sentAt = (updateData.sentAt instanceof Date ? updateData.sentAt : null) ?? dispute.sentAt ?? new Date();
  const firstPackage = await db.transaction(async (tx) => {
    // The helper's FOR UPDATE lock is the first statement: it re-checks the engagement (active, restoration, the
    // client's own) and serialises concurrent sends, so only one writes the event.
    const outcome = await recordFirstDisputePackage(tx, {
      engagementId,
      clientId: dispute.clientId,
      disputeId: dispute.id,
      occurredAt: sentAt,
      recordedById: input.actorUserId,
      requireRestoration: true,
    });
    if (outcome.kind === 'refused') throw new DisputeEngagementRefusedError(outcome.response);
    const bind = dispute.serviceEngagementId ? {} : { serviceEngagementId: engagementId };
    await tx.update(disputes).set({ ...updateData, ...bind }).where(eq(disputes.id, dispute.id));
    return outcome;
  });

  return { serviceEngagementId: engagementId, firstPackage };
}
