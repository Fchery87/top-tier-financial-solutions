import { randomUUID } from 'crypto';
import { and, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients, disputes, negativeItems, creditAccounts, systemSettings, tasks } from '@/db/schema';
import { lockRestorationEngagementShared, soleActiveRestorationEngagementId } from '@/lib/engagement-active';
import { generateUniqueDisputeLetter } from '@/lib/ai-letter-generator';
import { selectLibraryForGeneration } from '@/lib/letter-generation-library';
import { upsertJsonSetting } from '@/lib/settings-service';
import { isCompanyDispute } from '@/lib/dispute-policy-decision';
import { buildEscalationPlan, type EscalationPlan } from '@/lib/dispute-automation';
import { createDisputeDraft, disputeRefusalResponse } from '@/lib/disputes/create-and-submit';
import { decideHighRiskClaims } from '@/lib/high-risk-claim-gate';
import { decideEscalation, loadDisputeChain } from '@/lib/dispute-escalation-decision';
import { tryLoadLetterConsumerIdentity, type LetterConsumerIdentity, type LetterIdentityField } from '@/lib/letter-consumer-identity';
import { logServerEvent } from '@/lib/server-logger';
import { bureauLetterReasons } from '@/lib/disputes/bureau-letter-reasons';
import { lockRoundItem } from '@/lib/next-round-store';
import { BureauTemplateRefusedError, bureauItemLabel, type BureauRefusalFact } from '@/lib/bureau-letter-templates';
import { loadBureauLetterFacts, prepareBureauLetter, type PreparedBureauLetter } from '@/lib/disputes/bureau-letter-facts';
import { TEMPLATE_USED_NOTICE } from '@/lib/letter-generation-notice';
import { loadEffectiveNegativeItemsWithAccounts } from '@/lib/report-view/effective-items';

export const ESCALATION_LAST_RUN_SETTING_KEY = 'automation.dispute_escalations.last_run';

export interface RunDisputeEscalationOptions {
  dryRun: boolean;
}

const MANUAL_FOLLOW_UP_KINDS = ['personal_info', 'inquiry', 'secondary_bureau'] as const;
type ManualFollowUpKind = (typeof MANUAL_FOLLOW_UP_KINDS)[number];

/** The Postgres code of a failed query. Drizzle wraps the driver's error, so the code is often on a cause. */
function postgresErrorCode(error: unknown): string | null {
  for (let current: unknown = error, depth = 0; current && depth < 5; current = (current as { cause?: unknown }).cause, depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code)) return code;
  }
  return null;
}

/** Why a candidate was skipped, when staff must act on it. The automation screen words each reason. */
export type EscalationSkipReason =
  | { dispute_id: string; reason: 'letter_identity_incomplete'; missing: LetterIdentityField[] }
  | { dispute_id: string; reason: 'engagement_refused' }
  | { dispute_id: string; reason: 'letter_generation_refused' }
  | { dispute_id: string; reason: 'newer_dispute_result' }
  /** The recorded history does not allow a bureau letter yet. Only the kind of fact is stored, never client data. */
  | { dispute_id: string; reason: 'bureau_letter_refused'; missing: BureauRefusalFact }
  /** The dispute changed (deadline, response, status, archive, or another run) while its letter was generated. */
  | { dispute_id: string; reason: 'no_longer_eligible' }
  /** Staff marked the item not disputing, so no next-round draft is made for it. */
  | { dispute_id: string; reason: 'not_disputing' }
  /** Not a tradeline, so no next round is drafted automatically; staff follow up by hand. */
  | { dispute_id: string; reason: 'manual_follow_up'; item_kind: ManualFollowUpKind | 'combined' }
  /** The letter went to a creditor or collector: it never becomes a bureau letter, so staff follow up by hand. */
  | { dispute_id: string; reason: 'company_letter' }
  /** An unexpected failure; the dispute is unchanged and the next run picks it up again. */
  | { dispute_id: string; reason: 'error' };

export interface RunDisputeEscalationResult {
  /** False when any dispute failed unexpectedly. */
  success: boolean;
  errored: number;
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
    customReason: input.plan.letterDetail,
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

type CandidateOutcome =
  | { kind: 'escalated' }
  | { kind: 'would_escalate' }
  | { kind: 'deferred'; eligibleAt: Date | null | undefined }
  | { kind: 'skipped'; reason?: EscalationSkipReason };

const skip = (reason: EscalationSkipReason): CandidateOutcome => ({ kind: 'skipped', reason });

/** Escalates one due dispute, or says why not. */
async function escalateCandidate(dispute: typeof disputes.$inferSelect, now: Date, dryRun: boolean): Promise<CandidateOutcome> {
  if ((dispute.round || 1) >= 4) return { kind: 'skipped' };

  const [existingChild] = await db
    .select({ id: disputes.id })
    .from(disputes)
    .where(eq(disputes.priorDisputeId, dispute.id))
    .limit(1);

  if (existingChild) return { kind: 'skipped' };

  if (isCompanyDispute(dispute)) return skip({ dispute_id: dispute.id, reason: 'company_letter' });

  const manualKind = MANUAL_FOLLOW_UP_KINDS.find((kind) => kind === dispute.itemKind);
  if (manualKind) return skip({ dispute_id: dispute.id, reason: 'manual_follow_up', item_kind: manualKind });

  // A tradeline dispute that names no item is a combined letter.
  if (!dispute.negativeItemId) return skip({ dispute_id: dispute.id, reason: 'manual_follow_up', item_kind: 'combined' });
  const negativeItemId = dispute.negativeItemId;

  // Effective values (staff corrections applied) for the item and its account. Not-disputing items are
  // loaded only so the skip can be recorded; they never get a next-round draft.
  const [negativeItem] = await loadEffectiveNegativeItemsWithAccounts({ ids: [dispute.negativeItemId] }, { includeNotDisputing: true });
  const creditAccount = negativeItem?.account ? { accountNumber: negativeItem.account.accountNumber } : null;

  if (!negativeItem) return { kind: 'skipped' };
  if (negativeItem.disposition === 'not_disputing') return skip({ dispute_id: dispute.id, reason: 'not_disputing' });

  const plan = buildEscalationPlan({
    currentRound: dispute.round || 1,
    trigger: 'no_response',
    currentBureau: dispute.bureau,
  });

  const decision = plan.targetRecipient === 'cfpb'
    ? decideEscalation({ plan, history: await loadDisputeChain(dispute.id) })
    : null;
  if (decision?.kind === 'blocked') return { kind: 'deferred', eligibleAt: decision.eligibility.eligibleAt };

  // Automated escalations get the same server-side policy decision as staff
  // requests. A high-risk plan without the item's client-confirmed packet is
  // left for staff review.
  const claimDecision = await decideHighRiskClaims({
    clientId: dispute.clientId,
    reasonCodes: plan.reasonCodes,
    items: [{ kind: 'tradeline', id: negativeItem.id }],
    recipient: { targetRecipient: plan.targetRecipient, disputeType: plan.disputeType, methodology: plan.methodology },
  });
  if (claimDecision.kind !== 'approved') return { kind: 'skipped' };
  const { policyDecision, evidencePacketIds } = claimDecision;

  // The letter is written from the decrypted identity. Without a name and
  // full address there is no letter to draft; staff must complete the profile.
  const identityResult = await tryLoadLetterConsumerIdentity(dispute.clientId);
  if (!identityResult.ok) {
    logServerEvent({
      level: 'warn',
      event: 'server.lib.dispute.escalation.skipped.letter_identity_incomplete',
      metadata: { disputeId: dispute.id, missing: identityResult.error.missing.join(',') },
    });
    return skip({ dispute_id: dispute.id, reason: 'letter_identity_incomplete', missing: identityResult.error.missing });
  }

  // The recorded history decides the bureau letter, and can refuse it; checked before a dry run reports it.
  let prepared: PreparedBureauLetter | null = null;
  if (plan.targetRecipient === 'bureau') {
    try {
      prepared = await prepareBureauLetter({
        clientId: dispute.clientId,
        bureau: dispute.bureau,
        items: [{ id: negativeItem.id, kind: 'tradeline', label: bureauItemLabel(negativeItem) }],
        requestedDisputeType: plan.disputeType,
        round: plan.nextRound,
        reasonCodes: plan.reasonCodes,
        now,
      });
    } catch (error) {
      if (!(error instanceof BureauTemplateRefusedError)) throw error;
      return skip({ dispute_id: dispute.id, reason: 'bureau_letter_refused', missing: error.missingFact });
    }
    // This run follows a missed response. When a newer dispute of the item has a result, that plan and its type would
    // misstate the history: staff choose the follow-up.
    const latest = prepared.facts[negativeItem.id]?.earlier.at(-1);
    if (latest && latest.outcome !== 'unanswered' && latest.outcome !== 'no_response') {
      return skip({ dispute_id: dispute.id, reason: 'newer_dispute_result' });
    }
  }

  // Staff read these in the review task, which is stored as plain text: the account is not named there.
  const letterWarnings = (prepared?.warnings ?? []).map(warning => ` ${warning.replaceAll(bureauItemLabel(negativeItem), 'this account')}`).join('');

  if (dryRun) return { kind: 'would_escalate' };

  const letterParams = buildEscalationLetterParams({
    consumer: identityResult.identity,
    dispute,
    negativeItem,
    creditAccount: creditAccount || null,
    plan,
  });
  const letterReasons = plan.targetRecipient === 'bureau'
    ? await bureauLetterReasons({ clientId: dispute.clientId, itemIds: [negativeItem.id], bureau: dispute.bureau, round: letterParams.round, reasonCodes: letterParams.reasonCodes })
    : { reasonCodes: letterParams.reasonCodes, metro2Violations: undefined, findingsByItem: {} as Record<string, string[]> };
  // The template writes a follow-up and a complaint, so no library letter is credited.
  const librarySelection = prepared?.followUp || plan.targetRecipient === 'cfpb' ? undefined : await selectLibraryForGeneration({
    round: letterParams.round,
    targetRecipient: letterParams.targetRecipient,
    bureau: letterParams.itemData.bureau,
    itemType: letterParams.itemData.itemType,
    reasonCodes: letterReasons.reasonCodes,
    methodology: letterParams.methodology,
  });

  let generation;
  try {
    // A CFPB complaint states the recorded history; it is never refused for it.
    const facts = prepared?.facts[negativeItem.id] ?? (plan.targetRecipient === 'cfpb'
      ? (await loadBureauLetterFacts({
        clientId: dispute.clientId,
        bureau: dispute.bureau,
        items: [{ id: negativeItem.id, kind: 'tradeline', label: bureauItemLabel(negativeItem) }],
        reasonCodes: plan.reasonCodes,
        now,
      })).facts[negativeItem.id]
      : undefined);
    generation = await generateUniqueDisputeLetter({
      ...letterParams,
      // The templates state the recorded history themselves.
      ...(facts ? { customReason: undefined } : {}),
      itemData: {
        ...letterParams.itemData,
        bureauFacts: facts ? { ...facts, findings: letterReasons.findingsByItem[negativeItem.id] ?? facts.findings } : undefined,
      },
      reasonCodes: letterReasons.reasonCodes,
      metro2Violations: letterReasons.metro2Violations,
      librarySelection,
    });
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'LETTER_LINT_BLOCKED') {
      logServerEvent({ level: 'warn', event: 'server.lib.dispute.escalation.letter_generation_refused', resourceType: 'dispute', resourceId: dispute.id });
      return skip({ dispute_id: dispute.id, reason: 'letter_generation_refused' });
    }
    throw error;
  }

  const createdAt = new Date();
  const engagementId = dispute.serviceEngagementId
    ?? await soleActiveRestorationEngagementId(db, dispute.clientId).catch(() => null);
  // Generating the letter took time, so the dispute is locked and checked again, and the child and the parent are
  // written together. No report is read here, so none is locked.
  const persist = () => db.transaction(async (tx) => {
    // Staff may have marked the item not disputing while the letter was generated. The item lock that change takes holds
    // it off until the draft is written. Lock order: item, engagement, dispute.
    const item = await lockRoundItem(tx, dispute.clientId, negativeItemId);
    if (!item) return 'no_longer_eligible' as const;
    if (item.disposition === 'not_disputing') return 'not_disputing' as const;
    // Only the lock is wanted: a draft may belong to an engagement that is no longer active.
    if (engagementId) await lockRestorationEngagementShared(tx, engagementId, dispute.clientId);
    const [locked] = await tx
      .select()
      .from(disputes)
      .where(and(eq(disputes.id, dispute.id), dueForEscalation(now)))
      .for('update');
    if (!locked) return 'no_longer_eligible' as const;
    const [child] = await tx.select({ id: disputes.id }).from(disputes).where(eq(disputes.priorDisputeId, dispute.id)).limit(1);
    if (child) return 'no_longer_eligible' as const;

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
        id: negativeItem.id,
        kind: 'tradeline',
        bureauTemplate: prepared?.templates[negativeItem.id],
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
    // One review task for each escalated dispute, written with the escalation so neither exists without the other.
    await tx.insert(tasks).values({
      id: randomUUID(),
      clientId: dispute.clientId,
      title: `Review auto-escalated dispute R${plan.nextRound}`,
      description: `${getTaskMarker(dispute.id)} Verify and send drafted escalation ${draft.disputeId} for ${dispute.bureau}.${generation.source === 'template' ? ` ${TEMPLATE_USED_NOTICE}` : ''}${letterWarnings}`,
      status: 'todo',
      priority: 'high',
      dueDate: createdAt,
      visibleToClient: false,
      isBlocking: true,
      createdAt,
      updatedAt: createdAt,
    });
    return 'escalated' as const;
  });
  // Re-analysis locks disputes then items, the other way round, so the two can deadlock. Postgres has rolled this
  // transaction back, and the letter is already written, so the writes are simply tried once more.
  const persistOnceMore = (error: unknown) => {
    if (postgresErrorCode(error) !== '40P01') throw error;
    return persist();
  };
  const written = await persist().catch(persistOnceMore).catch((error: unknown) => {
    // A typed refusal (engagement gone or not restoration) skips this dispute; anything else is a real failure.
    if (disputeRefusalResponse(error)) return 'engagement_refused' as const;
    throw error;
  });
  return written === 'escalated' ? { kind: 'escalated' } : skip({ dispute_id: dispute.id, reason: written });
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
  let erroredCount = 0;
  let nextEligibilityAt: Date | null = null;

  for (const dispute of candidates) {
    let outcome: CandidateOutcome;
    try {
      outcome = await escalateCandidate(dispute, now, options.dryRun);
    } catch (error) {
      // One dispute's failure does not stop the others. Database errors echo query parameters, so only the code is logged.
      logServerEvent({
        level: 'error',
        event: 'server.lib.dispute.escalation.dispute_failed',
        resourceType: 'dispute',
        resourceId: dispute.id,
        metadata: { code: postgresErrorCode(error) ?? 'unknown' },
      });
      erroredCount += 1;
      outcome = skip({ dispute_id: dispute.id, reason: 'error' });
    }

    if (outcome.kind === 'escalated') escalatedCount += 1;
    else if (outcome.kind === 'would_escalate') wouldEscalateCount += 1;
    else if (outcome.kind === 'deferred') {
      deferredCount += 1;
      const { eligibleAt } = outcome;
      if (eligibleAt && (!nextEligibilityAt || eligibleAt < nextEligibilityAt)) nextEligibilityAt = eligibleAt;
    } else {
      skippedCount += 1;
      if (outcome.reason) skipReasons.push(outcome.reason);
    }
  }

  const result: RunDisputeEscalationResult = {
    success: erroredCount === 0,
    errored: erroredCount,
    dry_run: options.dryRun,
    checked: candidates.length,
    escalated: escalatedCount,
    would_escalate: wouldEscalateCount,
    skipped: skippedCount,
    skip_reasons: skipReasons,
    deferred: deferredCount,
    next_eligibility_at: nextEligibilityAt?.toISOString() || null,
  };

  await writeLastRun(
    {
      ranAt: now.toISOString(),
      success: result.success,
      errored: result.errored,
      dryRun: options.dryRun,
      checked: result.checked,
      escalated: result.escalated,
      wouldEscalate: result.would_escalate,
      skipped: result.skipped,
      skipReasons: result.skip_reasons,
      deferred: result.deferred,
      nextEligibilityAt: result.next_eligibility_at,
      error: erroredCount === 0 ? null : `${erroredCount} dispute(s) could not be escalated`,
    },
  );

  return result;
}

/** Records the run for the automation screen. A dry run never replaces the record of a live run. */
async function writeLastRun(run: { dryRun: boolean } & Record<string, unknown>) {
  await upsertJsonSetting(ESCALATION_LAST_RUN_SETTING_KEY, run, {
    category: 'compliance',
    description: 'Last run metadata for dispute escalation automation',
    replaceWhen: run.dryRun ? sql`(${systemSettings.settingValue}::jsonb ->> 'dryRun') is distinct from 'false'` : undefined,
  });
}

/** The error itself is not stored: the automation screen shows this record, and database errors echo client data. */
export async function writeDisputeEscalationFailure(dryRun: boolean) {
  await writeLastRun(
    {
      ranAt: new Date().toISOString(),
      success: false,
      dryRun,
      checked: 0,
      escalated: 0,
      wouldEscalate: 0,
      skipped: 0,
      skipReasons: [],
      deferred: 0,
      nextEligibilityAt: null,
      error: 'The dispute escalation run failed. See the server log.',
    },
  );
}
