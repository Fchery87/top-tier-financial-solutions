import { NextResponse } from 'next/server';
import { db } from '@/db/client';
import { disputes } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { evaluateComplianceGateAction } from '@/lib/compliance-gate';
import { syncComplianceGateStatus, type GateExecutor } from '@/lib/compliance-gate-sync';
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
  lockRestorationEngagementShared,
  resolveSubmissionEngagement,
} from '@/lib/engagement-active';
import { recordFirstDisputePackage, type FirstPackageResult } from '@/lib/disputes/first-dispute-package';
import {
  assertDraftHistoryAnswersCurrent,
  StaleHistoryAnswerError,
  UnreadableLetterSnapshotError,
  type DraftHistoryRow,
} from '@/lib/disputes/draft-history-freshness';
import { lockClientDisputeHistory } from '@/lib/disputes/history-lock';
import { createDatabaseLetterTransaction, saveDisputeLetterInTransaction, type SaveLetterInput, type SaveLetterResult } from '@/lib/dispute-letter-workflow';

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
export class DisputeLetterSaveRefusedError extends Error {
  constructor(readonly result: SaveLetterResult) {
    super('The dispute letter could not be saved');
  }
}

/** Maps the typed refusals of this module to the response a route sends; null for any other error. */
export function disputeRefusalResponse(error: unknown): NextResponse | null {
  if (error instanceof DisputeEngagementRefusedError) return error.response;
  if (error instanceof SubmissionRefusedError) {
    return NextResponse.json(
      { error: error.message, code: error.code, blocking_checks: error.blockers },
      { status: 409 },
    );
  }
  if (error instanceof StaleHistoryAnswerError) {
    return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
  }
  if (error instanceof UnreadableLetterSnapshotError) {
    return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
  }
  if (error instanceof DisputeCreationRefusedError) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
  if (error instanceof DisputeLetterSaveRefusedError) {
    if (error.result.kind === 'immutable') return NextResponse.json({ error: 'This letter is immutable' }, { status: 409 });
    if (error.result.kind === 'conflict') return NextResponse.json({ error: 'conflict', ...error.result }, { status: 409 });
    if (error.result.kind === 'blocked') return NextResponse.json({ error: 'This letter references data that is not in the client file.', ...error.result }, { status: 422 });
    if (error.result.kind === 'warnings') return NextResponse.json({ error: 'needs_acknowledgement', ...error.result }, { status: 409 });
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
  /** Set to write inside a transaction the caller already holds. */
  transaction?: Parameters<Parameters<typeof db.transaction>[0]>[0],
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
    const refusal = await engagementWrongServiceResponse(input.serviceEngagementId, input.clientId, transaction);
    if (refusal) throw new DisputeEngagementRefusedError(refusal);
  }

  // persistGeneratedDisputeDraft binds the named engagement, the stored one on a regeneration, else the client's sole
  // active credit restoration engagement, and reports which one it wrote.
  return transaction ? persistGeneratedDisputeDraft(input, transaction) : persistGeneratedDisputeDraft(input);
}

export interface SubmitDisputeInput {
  dispute: DraftHistoryRow & {
    serviceEngagementId: string | null;
    sentAt: Date | null;
    /** True when the dispute is already past draft/ready, so this write only edits it (no gate, no event). */
    alreadySent?: boolean;
  };
  /** The columns the route computed for this update (status, sentAt, tracking, deadlines, history...). */
  updateData: Record<string, unknown>;
  actorUserId: string | null;
  /** Set when the route already ran `assertSubmissionAllowed` (before saving a letter), so it is not repeated up front. */
  preflight?: SubmissionPreflight;
  letter?: SaveLetterInput;
  /** Run first in the transaction, before the engagement and dispute rows are locked (credit report locks go here). */
  beforeLocks?: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<void>;
  /** Extra writes in the same transaction, run just before the dispute update (the engagement row is locked first). */
  withinTransaction?: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<void>;
}

export interface SubmissionPreflight {
  engagementId: string;
}

export interface SubmitDisputeResult {
  serviceEngagementId: string;
  /** Null when the dispute was already sent (a tracking edit records no event). */
  firstPackage: FirstPackageResult | null;
  letter?: SaveLetterResult;
}

/** Refuses with the typed errors unless the engagement's Compliance Gate is cleared and its Cancellation Window is over. */
export async function refuseUnlessGateCleared(engagementId: string, executor: GateExecutor = db, now = new Date()): Promise<void> {
  const gate = await syncComplianceGateStatus(engagementId, now, executor);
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
}

/**
 * The early (unlocked) check for sending a dispute: resolves the active credit restoration engagement, then requires the
 * Compliance Gate cleared and the Cancellation Window over. A route calls it before it saves anything, so a refused send
 * leaves no side effect. `submitDispute` repeats the gate under the engagement lock.
 */
export async function assertSubmissionAllowed(
  dispute: { clientId: string; serviceEngagementId: string | null },
): Promise<SubmissionPreflight> {
  const resolved = await resolveSubmissionEngagement(dispute.serviceEngagementId, dispute.clientId);
  if (resolved.response) throw new DisputeEngagementRefusedError(resolved.response);
  await refuseUnlessGateCleared(resolved.engagementId);
  return { engagementId: resolved.engagementId };
}

/**
 * Sends a dispute (an unsent one moving to sent). Refuses (typed errors, HTTP 409) when there is no active credit
 * restoration engagement, when the Compliance Gate is not cleared, or while the Cancellation Window is open. The gate is
 * checked early (fast path) and again inside the transaction once the engagement row is locked FOR NO KEY UPDATE, from
 * records read after the lock, so a cancellation or a gate change that commits in between is caught. The transaction
 * records the `first_dispute_package_submitted` event once for the engagement (occurredAt is the dispute's sentAt) and
 * writes the dispute update. Callers must have validated Submission Tracking.
 *
 * A dispute that is already sent (`alreadySent`, default: it has a `sentAt`) is only being edited (tracking details, response data): the gate is not
 * re-run and no event is recorded; the engagement must still be the client's own and active.
 */
export async function submitDispute(input: SubmitDisputeInput): Promise<SubmitDisputeResult> {
  const { dispute, updateData } = input;

  if (dispute.alreadySent ?? Boolean(dispute.sentAt)) {
    const resolved = await resolveSubmissionEngagement(dispute.serviceEngagementId, dispute.clientId);
    if (resolved.response) throw new DisputeEngagementRefusedError(resolved.response);
    const engagementId = resolved.engagementId;
    await db.transaction(async (tx) => {
      await input.beforeLocks?.(tx);
      await lockClientDisputeHistory(tx, dispute.clientId);
      const refusal = await lockRestorationEngagementShared(tx, engagementId, dispute.clientId);
      if (refusal) throw new DisputeEngagementRefusedError(refusal);
      const bind = dispute.serviceEngagementId ? {} : { serviceEngagementId: engagementId };
      await input.withinTransaction?.(tx);
      await tx.update(disputes).set({ ...updateData, ...bind }).where(eq(disputes.id, dispute.id));
    });
    return { serviceEngagementId: engagementId, firstPackage: null };
  }

  const { engagementId } = input.preflight ?? await assertSubmissionAllowed(dispute);

  const sentAt = (updateData.sentAt instanceof Date ? updateData.sentAt : null) ?? new Date();
  if (sentAt.getTime() > Date.now()) {
    throw new SubmissionRefusedError('CANCELLATION_WINDOW_OPEN', ['submission_date'], 'A dispute cannot be recorded with a future submission date');
  }
  const firstPackage = await db.transaction(async (tx) => {
    await input.beforeLocks?.(tx);
    // Before the engagement lock: the history check below covers every engagement of the client.
    await lockClientDisputeHistory(tx, dispute.clientId);
    // The helper locks the engagement (only the report locks of beforeLocks precede it): it re-checks it (active,
    // restoration, the client's own) and serialises concurrent sends, so only one writes the event. The gate is re-evaluated once it is held.
    const outcome = await recordFirstDisputePackage(tx, {
      engagementId,
      clientId: dispute.clientId,
      disputeId: dispute.id,
      occurredAt: sentAt,
      recordedById: input.actorUserId,
      requireRestoration: true,
      afterLock: async (lockedTx) => {
        await refuseUnlessGateCleared(engagementId, lockedTx);
        await refuseUnlessGateCleared(engagementId, lockedTx, sentAt);
        await assertDraftHistoryAnswersCurrent(lockedTx, [dispute]);
      },
    });
    if (outcome.kind === 'refused') throw new DisputeEngagementRefusedError(outcome.response);
    const letter = input.letter
      ? await saveDisputeLetterInTransaction(createDatabaseLetterTransaction(tx), input.letter)
      : undefined;
    if (letter && letter.kind !== 'saved') throw new DisputeLetterSaveRefusedError(letter);
    await input.withinTransaction?.(tx);
    const bind = dispute.serviceEngagementId ? {} : { serviceEngagementId: engagementId };
    const mailed = updateData.submissionMethod === 'certified_mail' || updateData.submissionMethod === 'manual';
    await tx.update(disputes).set({ ...updateData, ...bind, deliveryStatus: mailed ? 'mailed' : null }).where(eq(disputes.id, dispute.id));
    return { ...outcome, letter };
  });

  return { serviceEngagementId: engagementId, firstPackage };
}
