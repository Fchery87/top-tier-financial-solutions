import { randomUUID } from 'crypto';
import { and, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients, disputes, negativeItems, creditAccounts, tasks } from '@/db/schema';
import { lockRestorationEngagementShared, soleActiveRestorationEngagementId } from '@/lib/engagement-active';
import { generateUniqueDisputeLetter } from '@/lib/ai-letter-generator';
import { selectLibraryForGeneration } from '@/lib/letter-generation-library';
import { setSetting } from '@/lib/settings-service';
import { buildEscalationPlan, type EscalationPlan } from '@/lib/dispute-automation';
import { createDisputeDraft, disputeRefusalResponse } from '@/lib/disputes/create-and-submit';
import { decideHighRiskClaims } from '@/lib/high-risk-claim-gate';
import { decideEscalation, loadDisputeChain } from '@/lib/dispute-escalation-decision';
import { tryLoadLetterConsumerIdentity, type LetterConsumerIdentity, type LetterIdentityField } from '@/lib/letter-consumer-identity';
import { logServerEvent } from '@/lib/server-logger';
import { bureauLetterReasons } from '@/lib/disputes/bureau-letter-reasons';
import { loadEffectiveNegativeItemsWithAccounts } from '@/lib/report-view/effective-items';

export const ESCALATION_LAST_RUN_SETTING_KEY = 'automation.dispute_escalations.last_run';

export interface RunDisputeEscalationOptions {
  dryRun: boolean;
}

/** Why a candidate was skipped, when staff must act on it. */
export type EscalationSkipReason =
  | { dispute_id: string; reason: 'letter_identity_incomplete'; missing: LetterIdentityField[] }
  | { dispute_id: string; reason: 'engagement_refused' }
  | { dispute_id: string; reason: 'letter_generation_refused' }
  /** The dispute changed (deadline, response, status, archive, or another run) while its letter was generated. */
  | { dispute_id: string; reason: 'no_longer_eligible' }
  /** Staff marked the item not disputing, so no next-round draft is made for it. */
  | { dispute_id: string; reason: 'not_disputing' };

export interface RunDisputeEscalationResult {
  success: true;
  dry_run: boolean;
  checked: number;
  escalated: number;
  would_escalate: number;
  skipped: number;
  skip_reasons: EscalationSkipReason[];
  deferred: number;
  next_eligibility_at: string | null;
}

interface EscalationLetterParamsInput {
  consumer: LetterConsumerIdentity;
  dispute: Pick<typeof disputes.$inferSelect, 'bureau'>;
  negativeItem: Pick<
    typeof negativeItems.$inferSelect,
    'id' | 'creditorName' | 'originalCreditor' | 'itemType' | 'amount' | 'dateReported'
  >;
  creditAccount: Pick<typeof creditAccounts.$inferSelect, 'accountNumber'> | null;
  plan: EscalationPlan;
}

export function buildEscalationLetterParams(input: EscalationLetterParamsInput) {
  return {
    disputeType: input.plan.disputeType,
    round: input.plan.nextRound,
    targetRecipient: input.plan.targetRecipient,
    methodology: input.plan.methodology,
    clientData: input.consumer,
    itemData: {
      creditorName: input.negativeItem.creditorName,
      originalCreditor: input.negativeItem.originalCreditor || undefined,
      accountNumber: input.creditAccount?.accountNumber || undefined,
      itemType: input.negativeItem.itemType,
      amount: input.negativeItem.amount || undefined,
      dateReported: input.negativeItem.dateReported?.toISOString() || undefined,
      bureau: input.dispute.bureau,
    },
    reasonCodes: input.plan.reasonCodes,
    customReason: input.plan.customReason,
  };
}

function getTaskMarker(disputeId: string): string {
  return `[AUTO_ESCALATION:${disputeId}]`;
}

/** What makes a dispute due for automatic escalation: selects the candidates, and re-checks one once it is locked. */
function dueForEscalation(now: Date) {
  return and(
    inArray(disputes.status, ['sent', 'in_progress', 'responded']),
    isNull(disputes.responseReceivedAt),
    lte(disputes.escalationReadyAt, now),
    // Archived clients get no automatic escalation (archived-client policy, ticket 07).
    sql`exists (select 1 from ${clients} where ${clients.id} = ${disputes.clientId} and ${clients.archivedAt} is null)`,
  );
}

export async function runDisputeEscalationAutomation(
  options: RunDisputeEscalationOptions
): Promise<RunDisputeEscalationResult> {
  const now = new Date();

  const candidates = await db.select().from(disputes).where(dueForEscalation(now));

  let escalatedCount = 0;
  let wouldEscalateCount = 0;
  let skippedCount = 0;
  const skipReasons: EscalationSkipReason[] = [];
  let deferredCount = 0;
  let nextEligibilityAt: Date | null = null;

  for (const dispute of candidates) {
    if ((dispute.round || 1) >= 4) {
      skippedCount += 1;
      continue;
    }

    const [existingChild] = await db
      .select({ id: disputes.id })
      .from(disputes)
      .where(eq(disputes.priorDisputeId, dispute.id))
      .limit(1);

    if (existingChild) {
      skippedCount += 1;
      continue;
    }

    if (!dispute.negativeItemId) {
      skippedCount += 1;
      continue;
    }

    // Effective values (staff corrections applied) for the item and its account. Not-disputing items are
    // loaded only so the skip can be recorded; they never get a next-round draft.
    const [negativeItem] = await loadEffectiveNegativeItemsWithAccounts({ ids: [dispute.negativeItemId] }, { includeNotDisputing: true });
    const creditAccount = negativeItem?.account ? { accountNumber: negativeItem.account.accountNumber } : null;

    if (!negativeItem) {
      skippedCount += 1;
      continue;
    }
    if (negativeItem.disposition === 'not_disputing') {
      skippedCount += 1;
      skipReasons.push({ dispute_id: dispute.id, reason: 'not_disputing' });
      continue;
    }

    const plan = buildEscalationPlan({
      currentRound: dispute.round || 1,
      trigger: 'no_response',
      currentBureau: dispute.bureau,
    });

    const decision = plan.targetRecipient === 'cfpb'
      ? decideEscalation({ plan, history: await loadDisputeChain(dispute.id) })
      : null;
    if (decision?.kind === 'blocked') {
      deferredCount += 1;
      const eligibleAt = decision.eligibility.eligibleAt;
      if (eligibleAt && (!nextEligibilityAt || eligibleAt < nextEligibilityAt)) nextEligibilityAt = eligibleAt;
      continue;
    }

    // Automated escalations get the same server-side policy decision as staff
    // requests. A high-risk plan without the item's client-confirmed packet is
    // left for staff review.
    const claimDecision = await decideHighRiskClaims({
      clientId: dispute.clientId,
      reasonCodes: plan.reasonCodes,
      items: [{ kind: 'tradeline', id: negativeItem.id }],
      recipient: { targetRecipient: plan.targetRecipient, disputeType: plan.disputeType, methodology: plan.methodology },
    });
    if (claimDecision.kind !== 'approved') {
      skippedCount += 1;
      continue;
    }
    const { policyDecision, evidencePacketIds } = claimDecision;

    // The letter is written from the decrypted identity. Without a name and
    // full address there is no letter to draft; staff must complete the profile.
    const identityResult = await tryLoadLetterConsumerIdentity(dispute.clientId);
    if (!identityResult.ok) {
      skippedCount += 1;
      skipReasons.push({ dispute_id: dispute.id, reason: 'letter_identity_incomplete', missing: identityResult.error.missing });
      logServerEvent({
        level: 'warn',
        event: 'server.lib.dispute.escalation.skipped.letter_identity_incomplete',
        metadata: { disputeId: dispute.id, missing: identityResult.error.missing.join(',') },
      });
      continue;
    }

    if (options.dryRun) {
      wouldEscalateCount += 1;
      continue;
    }

    const letterParams = buildEscalationLetterParams({
      consumer: identityResult.identity,
      dispute,
      negativeItem,
      creditAccount: creditAccount || null,
      plan,
    });
    const letterReasons = plan.targetRecipient === 'bureau'
      ? await bureauLetterReasons({ clientId: dispute.clientId, itemIds: [negativeItem.id], bureau: dispute.bureau, round: letterParams.round, reasonCodes: letterParams.reasonCodes })
      : { reasonCodes: letterParams.reasonCodes, metro2Violations: undefined };
    const librarySelection = await selectLibraryForGeneration({
      round: letterParams.round,
      targetRecipient: letterParams.targetRecipient,
      bureau: letterParams.itemData.bureau,
      itemType: letterParams.itemData.itemType,
      reasonCodes: letterReasons.reasonCodes,
      methodology: letterParams.methodology,
    });

    let generation;
    try {
      generation = await generateUniqueDisputeLetter({ ...letterParams, ...letterReasons, librarySelection });
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'LETTER_LINT_BLOCKED') {
        skippedCount += 1;
        skipReasons.push({ dispute_id: dispute.id, reason: 'letter_generation_refused' });
        logServerEvent({ level: 'warn', event: 'server.lib.dispute.escalation.letter_generation_refused', resourceType: 'dispute', resourceId: dispute.id });
        continue;
      }
      throw error;
    }

    const createdAt = new Date();
    const engagementId = dispute.serviceEngagementId
      ?? await soleActiveRestorationEngagementId(db, dispute.clientId).catch(() => null);
    // Generating the letter took time, so the dispute is locked and checked again, and the child and the parent are
    // written together. Lock order: engagement, then dispute (no report is read here, so none is locked).
    const persist = db.transaction(async (tx) => {
      // Only the lock is wanted: a draft may belong to an engagement that is no longer active.
      if (engagementId) await lockRestorationEngagementShared(tx, engagementId, dispute.clientId);
      const [locked] = await tx
        .select()
        .from(disputes)
        .where(and(eq(disputes.id, dispute.id), dueForEscalation(now)))
        .for('update');
      if (!locked) return null;
      const [child] = await tx.select({ id: disputes.id }).from(disputes).where(eq(disputes.priorDisputeId, dispute.id)).limit(1);
      if (child) return null;

      const draft = await createDisputeDraft({
        // The escalation stays on the engagement the escalated dispute was written under.
        serviceEngagementId: engagementId,
        citedFindings: letterReasons.metro2Violations,
        clientId: dispute.clientId,
        negativeItemId: dispute.negativeItemId,
        bureau: dispute.bureau,
        disputeReason: `Auto escalation: ${plan.customReason}`,
        disputeType: plan.disputeType,
        round: plan.nextRound,
        escalationPath: plan.targetRecipient,
        letterContent: generation.letter,
        creditorName: negativeItem.creditorName,
        accountNumber: creditAccount?.accountNumber || null,
        generatedByAi: generation.source === 'ai',
        methodology: plan.methodology,
        priorDisputeId: dispute.id,
        reasonCodes: letterReasons.reasonCodes,
        policyDecision,
        evidencePacketIds,
        items: [{
          kind: 'tradeline',
          bureau: dispute.bureau,
          creditorName: negativeItem.creditorName,
          originalCreditor: negativeItem.originalCreditor,
          accountNumber: creditAccount?.accountNumber || null,
          itemType: negativeItem.itemType,
          amount: negativeItem.amount,
          dateReported: negativeItem.dateReported?.toISOString(),
        }],
        selection: librarySelection,
      }, tx);

      await tx
        .update(disputes)
        .set({
          status: 'escalated',
          outcome: locked.outcome || 'no_response',
          escalationReason: 'Automatically escalated due to no response within SLA window.',
          updatedAt: createdAt,
        })
        .where(eq(disputes.id, dispute.id));
      return { draft };
    });
    const written = await persist.catch((error: unknown) => {
      // A typed refusal (engagement gone or not restoration) skips this dispute; anything else is a real failure.
      if (disputeRefusalResponse(error)) return 'refused' as const;
      throw error;
    });
    if (written === 'refused' || !written) {
      skippedCount += 1;
      skipReasons.push({ dispute_id: dispute.id, reason: written ? 'engagement_refused' : 'no_longer_eligible' });
      continue;
    }
    const persistedDraft = written.draft;

    const [openTask] = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.clientId, dispute.clientId),
          eq(tasks.status, 'todo'),
          eq(tasks.title, `Review auto-escalated dispute R${plan.nextRound}`)
        )
      )
      .limit(1);

    if (!openTask) {
      await db.insert(tasks).values({
        id: randomUUID(),
        clientId: dispute.clientId,
        title: `Review auto-escalated dispute R${plan.nextRound}`,
        description: `${getTaskMarker(dispute.id)} Verify and send drafted escalation ${persistedDraft.disputeId} for ${dispute.bureau}.`,
        status: 'todo',
        priority: 'high',
        dueDate: createdAt,
        visibleToClient: false,
        isBlocking: true,
        createdAt,
        updatedAt: createdAt,
      });
    }

    escalatedCount += 1;
  }

  const result: RunDisputeEscalationResult = {
    success: true,
    dry_run: options.dryRun,
    checked: candidates.length,
    escalated: escalatedCount,
    would_escalate: wouldEscalateCount,
    skipped: skippedCount,
    skip_reasons: skipReasons,
    deferred: deferredCount,
    next_eligibility_at: nextEligibilityAt?.toISOString() || null,
  };

  await setSetting(
    ESCALATION_LAST_RUN_SETTING_KEY,
    {
      ranAt: now.toISOString(),
      success: true,
      dryRun: options.dryRun,
      checked: result.checked,
      escalated: result.escalated,
      wouldEscalate: result.would_escalate,
      skipped: result.skipped,
      skipReasons: result.skip_reasons,
      deferred: result.deferred,
      nextEligibilityAt: result.next_eligibility_at,
      error: null,
    },
    'json',
    'compliance',
    'Last run metadata for dispute escalation automation'
  );

  return result;
}

export async function writeDisputeEscalationFailure(error: unknown) {
  await setSetting(
    ESCALATION_LAST_RUN_SETTING_KEY,
    {
      ranAt: new Date().toISOString(),
      success: false,
      dryRun: false,
      checked: 0,
      escalated: 0,
      wouldEscalate: 0,
      skipped: 0,
      skipReasons: [],
      deferred: 0,
      nextEligibilityAt: null,
      error: error instanceof Error ? error.message : 'Unknown error',
    },
    'json',
    'compliance',
    'Last run metadata for dispute escalation automation'
  );
}
