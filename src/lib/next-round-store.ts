import { randomUUID } from 'crypto';
import { and, eq, inArray, max, ne, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { clientIdentityDocuments, clients, creditReports, deletionCharges, disputeCycles, disputes, inquiryDisputes, negativeItems, personalInfoDisputes, serviceEngagements } from '@/db/schema';
import { recordAdminActivity } from '@/lib/admin-activity';
import { decryptClientName } from '@/lib/client-display-identity';
import { selectPrimaryEngagement } from '@/lib/client-workspace/stage-steps';
import { decideAddToRound, parseSelection, removeFromRound, trayCounts, type RoundRefusal, type SelectionEntry } from '@/lib/next-round';
import { readableCreditorName } from '@/lib/db-encryption';
import { isBureauDispute } from '@/lib/dispute-policy-decision';
import { loadLiveInvoicedRounds } from '@/lib/round-invoice-rounds';
import { PERSONAL_INFORMATION_NAME } from '@/lib/disputes/typed-subject';
import { getSecondaryBureau } from '@/lib/secondary-bureaus';
import { loadEffectiveNegativeItems } from '@/lib/report-view/effective-items';
import { logServerEvent } from '@/lib/server-logger';
import type { SpecificBureau } from '@/lib/tradeline-matching';
import { isSecondaryBureauId, isKnownBureauId, normalizeTypedDisputeItem } from '@/lib/typed-dispute-items';

/** Hold the same ordered item locks as re-parse through the JSON selection write. */
export async function createSelectedDraft(input: { clientId: string; serviceEngagementId: string; cycleNumber: number; itemSelection: SelectionEntry[] }) {
  return db.transaction(async tx => {
    const selections = input.itemSelection.map((entry) => normalizeTypedDisputeItem(entry)).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    if (selections.length !== input.itemSelection.length) return null;
    const tradelineIds = [...new Set(selections.filter((entry) => entry.item_kind === 'tradeline').map((entry) => entry.item_id))];
    const personalIds = [...new Set(selections.filter((entry) => entry.item_kind === 'personal_info').map((entry) => entry.item_id))];
    const inquiryIds = [...new Set(selections.filter((entry) => entry.item_kind === 'inquiry').map((entry) => entry.item_id))];
    const [items, personal, inquiries] = await Promise.all([
      tradelineIds.length ? tx.select({ id: negativeItems.id }).from(negativeItems).where(and(eq(negativeItems.clientId, input.clientId), inArray(negativeItems.id, tradelineIds))).orderBy(negativeItems.id).for('update') : [],
      personalIds.length ? tx.select({ id: personalInfoDisputes.id }).from(personalInfoDisputes).where(and(eq(personalInfoDisputes.clientId, input.clientId), inArray(personalInfoDisputes.id, personalIds))) : [],
      inquiryIds.length ? tx.select({ id: inquiryDisputes.id }).from(inquiryDisputes).where(and(eq(inquiryDisputes.clientId, input.clientId), inArray(inquiryDisputes.id, inquiryIds))) : [],
    ]);
    const tradelineOwned = new Set(items.map(item => item.id));
    const personalOwned = new Set(personal.map(item => item.id));
    const inquiryOwned = new Set(inquiries.map(item => item.id));
    if (selections.some((entry) => {
      if (!isKnownBureauId(entry.bureau)) return true;
      if (entry.item_kind === 'secondary_bureau') return !isSecondaryBureauId(entry.item_id) || entry.bureau !== entry.item_id;
      if (entry.item_kind === 'tradeline') return !tradelineOwned.has(entry.item_id);
      if (entry.item_kind === 'personal_info') return !personalOwned.has(entry.item_id);
      return !inquiryOwned.has(entry.item_id);
    })) return null;
    const now = new Date();
    const [created] = await tx.insert(disputeCycles).values({ clientId: input.clientId, serviceEngagementId: input.serviceEngagementId, cycleNumber: input.cycleNumber, id: randomUUID(), status: 'draft',
      itemSelection: JSON.stringify(input.itemSelection), createdAt: now, updatedAt: now }).returning();
    return created;
  });
}

/**
 * The next-round list lives in the engagement's single draft `dispute_cycles` row. Writes follow the
 * global lock order: negative item (`FOR NO KEY UPDATE` when also locking the engagement, so foreign-key
 * `FOR KEY SHARE` locks from `deletion_charges` inserts cannot deadlock against it), then service
 * engagement (`FOR UPDATE` in `lockOrCreateDraft`, matching `createRoundDraft`), then draft cycle
 * (`FOR UPDATE`). The partial unique index `dispute_cycles_one_draft_per_engagement` backs the one-draft rule.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Rejected<S extends number, C extends string = string> = { result: 'rejected'; status: S; code: C; error: string };
const refuse = <S extends number, C extends string>(status: S, code: C, error: string): Rejected<S, C> => ({ result: 'rejected', status, code, error });

export type DraftCycle = { id: string; cycleNumber: number; selection: SelectionEntry[] };

/** The engagement's draft cycle, or null. With `lock`, the row is locked for the caller's transaction. */
export async function loadDraftCycle(
  engagementId: string,
  executor: Pick<typeof db, 'select'> = db,
  options: { lock?: boolean } = {},
): Promise<DraftCycle | null> {
  const query = executor
    .select({ id: disputeCycles.id, cycleNumber: disputeCycles.cycleNumber, itemSelection: disputeCycles.itemSelection })
    .from(disputeCycles)
    .where(and(eq(disputeCycles.serviceEngagementId, engagementId), eq(disputeCycles.status, 'draft')))
    .limit(1);
  const [row] = options.lock ? await query.for('update') : await query;
  return row ? { id: row.id, cycleNumber: row.cycleNumber, selection: parseSelection(row.itemSelection) } : null;
}

type EngagementRow = { id: string; serviceType: string; openedAt: Date | null };

/**
 * Pure: which active engagement owns the item's round. The report's engagement when it is among the
 * client's active engagements; otherwise the primary active credit restoration engagement; else null.
 */
export function resolveRoundEngagement(activeEngagements: readonly EngagementRow[], reportEngagementId: string | null): string | null {
  if (reportEngagementId && activeEngagements.some((engagement) => engagement.id === reportEngagementId)) return reportEngagementId;
  return selectPrimaryEngagement(activeEngagements.filter((engagement) => engagement.serviceType === 'credit_restoration'))?.id ?? null;
}

/** Locks the client's negative item row and returns it with its report's engagement id, or null. */
export async function lockRoundItem(
  tx: Tx,
  clientId: string,
  negativeItemId: string,
  mode: 'update' | 'no key update' = 'update',
) {
  const [item] = await tx
    .select({ id: negativeItems.id, disposition: negativeItems.disposition, reportEngagementId: creditReports.serviceEngagementId })
    .from(negativeItems)
    .innerJoin(creditReports, eq(creditReports.id, negativeItems.creditReportId))
    .where(and(eq(negativeItems.id, negativeItemId), eq(negativeItems.clientId, clientId)))
    .limit(1)
    .for(mode, { of: negativeItems });
  return item ?? null;
}

/** The engagement whose draft holds this client's item (see `resolveRoundEngagement`). */
export async function roundEngagementFor(
  executor: Pick<typeof db, 'select'>,
  clientId: string,
  reportEngagementId: string | null,
): Promise<string | null> {
  const engagements = await executor
    .select({ id: serviceEngagements.id, serviceType: serviceEngagements.serviceType, openedAt: serviceEngagements.openedAt })
    .from(serviceEngagements)
    .where(and(eq(serviceEngagements.clientId, clientId), eq(serviceEngagements.status, 'active')));
  return resolveRoundEngagement(engagements, reportEngagementId);
}

/**
 * Next round number: one past the highest bureau round or cycle number used, and past every round already billed. A
 * company letter or CFPB complaint is no bureau round, but a removal a company letter won is billed under its round
 * number, and a later bureau round with that number could not be invoiced.
 */
async function nextCycleNumber(
  tx: Tx,
  engagementId: string,
  options: { excludeCycleId?: string; charged?: number; invoiced?: Set<number> } = {},
): Promise<number> {
  const rows = await tx
    .select({
      round: disputes.round,
      escalationPath: disputes.escalationPath,
      disputeType: disputes.disputeType,
      methodology: disputes.methodology,
      policyDecision: disputes.policyDecision,
    })
    .from(disputes)
    .where(eq(disputes.serviceEngagementId, engagementId));
  const highestRound = Math.max(0, ...rows.filter(row => isBureauDispute(row)).map(row => row.round ?? 0));
  const [cycles] = await tx
    .select({ value: max(disputeCycles.cycleNumber) })
    .from(disputeCycles)
    .where(options.excludeCycleId
      ? and(eq(disputeCycles.serviceEngagementId, engagementId), ne(disputeCycles.id, options.excludeCycleId))
      : eq(disputeCycles.serviceEngagementId, engagementId));
  const chargedValue = options.charged ?? (await tx
    .select({ value: max(deletionCharges.disputeRound) })
    .from(deletionCharges)
    .where(eq(deletionCharges.serviceEngagementId, engagementId)))[0]?.value ?? 0;
  const invoiced = options.invoiced ?? await loadLiveInvoicedRounds(tx, engagementId);
  return Math.max(highestRound, cycles?.value ?? 0, chargedValue, ...invoiced) + 1;
}

/**
 * If a reused draft's round number is no longer above every charged or live-invoiced round and no dispute belongs to
 * that cycle yet, moves it to the next free number in the same transaction.
 */
async function refreshDraftCycleNumber(tx: Tx, engagementId: string, draft: DraftCycle, now: Date): Promise<DraftCycle> {
  const [charged] = await tx
    .select({ value: max(deletionCharges.disputeRound) })
    .from(deletionCharges)
    .where(eq(deletionCharges.serviceEngagementId, engagementId));
  const invoiced = await loadLiveInvoicedRounds(tx, engagementId);
  const highestBilled = Math.max(0, charged?.value ?? 0, ...invoiced);
  if (draft.cycleNumber > highestBilled) return draft;
  const [linkedDispute] = await tx
    .select({ id: disputes.id })
    .from(disputes)
    .where(eq(disputes.disputeCycleId, draft.id))
    .limit(1);
  if (linkedDispute) return draft;
  const cycleNumber = await nextCycleNumber(tx, engagementId, { excludeCycleId: draft.id, charged: charged?.value ?? 0, invoiced });
  await tx
    .update(disputeCycles)
    .set({ cycleNumber, updatedAt: now })
    .where(eq(disputeCycles.id, draft.id));
  return { ...draft, cycleNumber };
}

/**
 * Locks the engagement row `FOR UPDATE` (matching `createRoundDraft`, so a draft and a round invoice cannot pick the
 * same number concurrently), then locks and refreshes any existing draft or creates an empty one directly (the empty
 * list is valid here; evaluateDisputeCycleDraft is for the dispute-cycles route). A concurrent request may win the
 * partial unique index: the insert then does nothing (no aborted transaction) and the winner's draft is locked and reused.
 */
export async function lockOrCreateDraft(tx: Tx, clientId: string, engagementId: string, now: Date): Promise<DraftCycle> {
  await tx
    .select({ id: serviceEngagements.id })
    .from(serviceEngagements)
    .where(and(eq(serviceEngagements.id, engagementId), eq(serviceEngagements.clientId, clientId)))
    .limit(1)
    .for('update');
  const existing = await loadDraftCycle(engagementId, tx, { lock: true });
  if (existing) return refreshDraftCycleNumber(tx, engagementId, existing, now);
  const cycleNumber = await nextCycleNumber(tx, engagementId);
  const [created] = await tx
    .insert(disputeCycles)
    .values({ id: randomUUID(), clientId, serviceEngagementId: engagementId, cycleNumber, status: 'draft', itemSelection: '[]', createdAt: now, updatedAt: now })
    .onConflictDoNothing()
    .returning({ id: disputeCycles.id, cycleNumber: disputeCycles.cycleNumber });
  if (created) return { id: created.id, cycleNumber: created.cycleNumber, selection: [] };
  const raced = await loadDraftCycle(engagementId, tx, { lock: true });
  if (!raced) throw new Error('Draft dispute cycle could not be created');
  return refreshDraftCycleNumber(tx, engagementId, raced, now);
}

/** The client's draft the next-round screen shows: that of the primary active engagement that has one. */
async function findShownDraft(executor: Pick<typeof db, 'select'>, clientId: string): Promise<(DraftCycle & { engagementId: string }) | null> {
  const drafts = await executor
    .select({
      id: disputeCycles.id,
      cycleNumber: disputeCycles.cycleNumber,
      itemSelection: disputeCycles.itemSelection,
      engagementId: serviceEngagements.id,
      serviceType: serviceEngagements.serviceType,
      openedAt: serviceEngagements.openedAt,
    })
    .from(disputeCycles)
    .innerJoin(serviceEngagements, eq(serviceEngagements.id, disputeCycles.serviceEngagementId))
    .where(and(eq(disputeCycles.clientId, clientId), eq(disputeCycles.status, 'draft'), eq(serviceEngagements.status, 'active')));
  const chosen = selectPrimaryEngagement(drafts.map((draft) => ({ ...draft, cycleId: draft.id, id: draft.engagementId })));
  return chosen ? { id: chosen.cycleId, cycleNumber: chosen.cycleNumber, selection: parseSelection(chosen.itemSelection), engagementId: chosen.id } : null;
}

/**
 * Locks the shown draft. A round-0 or secondary-bureau entry has no negative item row to lock first, and belongs to no
 * report, so it is removed from the draft the screen lists it in.
 */
async function lockShownDraft(tx: Tx, clientId: string): Promise<DraftCycle | null> {
  const shown = await findShownDraft(tx, clientId);
  return shown ? lockClientDraft(tx, clientId, shown.id) : null;
}

/** Locks one of this client's draft cycles; null for another client's cycle or one already past draft. */
async function lockClientDraft(tx: Tx, clientId: string, cycleId: string): Promise<DraftCycle | null> {
  const [row] = await tx
    .select({ id: disputeCycles.id, cycleNumber: disputeCycles.cycleNumber, itemSelection: disputeCycles.itemSelection })
    .from(disputeCycles)
    .where(and(eq(disputeCycles.id, cycleId), eq(disputeCycles.clientId, clientId), eq(disputeCycles.status, 'draft')))
    .for('update');
  return row ? { id: row.id, cycleNumber: row.cycleNumber, selection: parseSelection(row.itemSelection) } : null;
}

export type AddToNextRoundResult =
  | { result: 'added'; cycleId: string; added: SpecificBureau[]; refused: RoundRefusal[] }
  | (Rejected<400 | 404 | 409> & { refused?: RoundRefusal[] });

export async function addToNextRound(input: {
  clientId: string;
  negativeItemId: string;
  bureaus: SpecificBureau[];
  reasonCode: string;
  reasonText: string;
  evidenceDocumentIds: string[];
  actorUserId: string;
  now: Date;
}): Promise<AddToNextRoundResult> {
  try {
    return await db.transaction(async (tx): Promise<AddToNextRoundResult> => {
      // NO KEY UPDATE (not FOR UPDATE): still serializes against disposition changes, removes and reparses, while
      // letting foreign-key FOR KEY SHARE locks from deletion_charges inserts succeed without deadlocking on the
      // engagement lock taken next.
      const item = await lockRoundItem(tx, input.clientId, input.negativeItemId, 'no key update');
      if (!item) return refuse(404, 'NOT_FOUND', 'Item not found');
      const engagementId = await roundEngagementFor(tx, input.clientId, item.reportEngagementId);
      if (!engagementId) return refuse(409, 'NO_ENGAGEMENT', 'This client has no active credit restoration engagement');

      const draft = await lockOrCreateDraft(tx, input.clientId, engagementId, input.now);

      const evidenceIds = [...new Set(input.evidenceDocumentIds)];
      if (evidenceIds.length > 0) {
        const accepted = await tx
          .select({ id: clientIdentityDocuments.id })
          .from(clientIdentityDocuments)
          .where(and(
            eq(clientIdentityDocuments.clientId, input.clientId),
            eq(clientIdentityDocuments.reviewStatus, 'accepted'),
            inArray(clientIdentityDocuments.id, evidenceIds),
          ));
        if (accepted.length !== evidenceIds.length) return refuse(400, 'INVALID_VALUE', 'Supporting documents must be accepted documents of this client');
      }

      const openDisputes = await tx
        .select({
          negativeItemId: disputes.negativeItemId,
          bureau: disputes.bureau,
          status: disputes.status,
          escalationPath: disputes.escalationPath,
          disputeType: disputes.disputeType,
          methodology: disputes.methodology,
          policyDecision: disputes.policyDecision,
        })
        .from(disputes)
        .where(and(eq(disputes.clientId, input.clientId), eq(disputes.negativeItemId, input.negativeItemId)));
      // Effective bureau flags, so a staff correction of on_experian counts. Disposition comes from the locked row.
      const [effective] = await loadEffectiveNegativeItems({ ids: [input.negativeItemId] }, { includeNotDisputing: true });
      if (!effective) return refuse(404, 'NOT_FOUND', 'Item not found');

      const decision = decideAddToRound({
        item: {
          id: item.id,
          disposition: item.disposition,
          onTransunion: effective.onTransunion === true,
          onExperian: effective.onExperian === true,
          onEquifax: effective.onEquifax === true,
        },
        bureaus: input.bureaus,
        reasonCode: input.reasonCode,
        reasonText: input.reasonText,
        evidenceDocumentIds: evidenceIds,
        existingSelection: draft.selection,
        openDisputes,
        actorUserId: input.actorUserId,
        now: input.now,
      });
      if (!decision.ok) {
        return { ...refuse(decision.code === 'NO_BUREAUS' ? 400 : 409, decision.code, decision.error), refused: decision.refused };
      }

      await tx
        .update(disputeCycles)
        .set({ itemSelection: JSON.stringify(decision.selection), updatedAt: input.now })
        .where(eq(disputeCycles.id, draft.id));
      await recordAdminActivity(tx, {
        actorUserId: input.actorUserId,
        action: 'next_round.item_added',
        subjectType: 'dispute_cycle',
        subjectId: draft.id,
        metadata: { cycleId: draft.id, negativeItemId: input.negativeItemId, added: decision.added },
      });
      return { result: 'added', cycleId: draft.id, added: decision.added, refused: decision.refused };
    });
  } catch {
    // Drizzle errors echo query parameters; log only the target and rethrow a plain error.
    logServerEvent({ level: 'error', event: 'server.next_round.add.error', resourceType: 'negative_item', resourceId: input.negativeItemId });
    throw new Error('Adding to the next round failed');
  }
}

export async function removeFromNextRound(input: {
  clientId: string;
  negativeItemId: string;
  cycleId?: string;
  bureaus: SpecificBureau[] | null;
  actorUserId: string;
  now: Date;
}): Promise<{ result: 'removed'; cycleId: string } | Rejected<404, 'NOT_FOUND'>> {
  const notFound = () => refuse(404, 'NOT_FOUND', 'That item is not in the next round');
  try {
    return await db.transaction(async (tx) => {
      const item = await lockRoundItem(tx, input.clientId, input.negativeItemId);
      let draft: DraftCycle | null;
      if (input.cycleId) {
        draft = await lockClientDraft(tx, input.clientId, input.cycleId);
      } else if (item) {
        const engagementId = await roundEngagementFor(tx, input.clientId, item.reportEngagementId);
        if (!engagementId) return notFound();
        draft = await loadDraftCycle(engagementId, tx, { lock: true });
      } else {
        draft = await lockShownDraft(tx, input.clientId);
      }
      // One item can hold several entries, one per bureau. Without a tradeline row, only a typed entry may match.
      const entries = draft?.selection.filter((candidate) => candidate.negativeItemId === input.negativeItemId
        && (item || (candidate.itemKind && candidate.itemKind !== 'tradeline'))) ?? [];
      if (!draft || entries.length === 0) return notFound();
      if (input.bureaus && !input.bureaus.some((bureau) => entries.some((entry) => entry.bureaus.includes(bureau)))) return notFound();

      // Removing the last entry keeps the empty draft; the next add reuses it.
      const selection = removeFromRound(draft.selection, input.negativeItemId, input.bureaus);
      await tx
        .update(disputeCycles)
        .set({ itemSelection: JSON.stringify(selection), updatedAt: input.now })
        .where(eq(disputeCycles.id, draft.id));
      await recordAdminActivity(tx, {
        actorUserId: input.actorUserId,
        action: 'next_round.item_removed',
        subjectType: 'dispute_cycle',
        subjectId: draft.id,
        metadata: { cycleId: draft.id, negativeItemId: input.negativeItemId, bureaus: input.bureaus },
      });
      return { result: 'removed' as const, cycleId: draft.id };
    });
  } catch {
    logServerEvent({ level: 'error', event: 'server.next_round.remove.error', resourceType: 'negative_item', resourceId: input.negativeItemId });
    throw new Error('Removing from the next round failed');
  }
}

/** draft -> ready once letters are generated from the cycle. Idempotent; true when the row moved. */
export async function markCycleReady(cycleId: string, now: Date, executor: Pick<typeof db, 'update'> = db): Promise<boolean> {
  const moved = await executor
    .update(disputeCycles)
    .set({ status: 'ready', updatedAt: now })
    .where(and(eq(disputeCycles.id, cycleId), eq(disputeCycles.status, 'draft')))
    .returning({ id: disputeCycles.id });
  return (moved ?? []).length > 0;
}

/**
 * ready -> sent once every dispute of the cycle has been sent. One conditional statement, so it is
 * idempotent and never moves a cycle with no disputes or with an unsent one. True when the row moved.
 */
export async function markCycleSentIfComplete(cycleId: string, now: Date, executor: Pick<typeof db, 'update'> = db): Promise<boolean> {
  const moved = await executor
    .update(disputeCycles)
    .set({ status: 'sent', updatedAt: now })
    .where(and(
      eq(disputeCycles.id, cycleId),
      eq(disputeCycles.status, 'ready'),
      sql`exists (select 1 from ${disputes} where ${disputes.disputeCycleId} = ${cycleId})`,
      sql`not exists (select 1 from ${disputes} where ${disputes.disputeCycleId} = ${cycleId} and ${disputes.sentAt} is null)`,
    ))
    .returning({ id: disputeCycles.id });
  return (moved ?? []).length > 0;
}

type CycleMoveInput = { cycleId: string; actorUserId: string; now: Date };

/**
 * The status moves with their admin activity row in one transaction. The transaction touches only
 * the cycle row (no negative item lock after it), so it cannot invert the store's lock order
 * "negative item, then cycle" used by add, remove and disposition changes.
 */
async function moveCycle(input: CycleMoveInput, to: 'ready' | 'sent'): Promise<boolean> {
  return db.transaction(async (tx) => {
    const moved = to === 'ready'
      ? await markCycleReady(input.cycleId, input.now, tx)
      : await markCycleSentIfComplete(input.cycleId, input.now, tx);
    if (moved) {
      await recordAdminActivity(tx, {
        actorUserId: input.actorUserId,
        action: `dispute_cycle.${to}`,
        subjectType: 'dispute_cycle',
        subjectId: input.cycleId,
        metadata: { cycleId: input.cycleId, status: to },
      });
    }
    return moved;
  });
}

/** Letters were generated from the cycle: draft -> ready, audited. */
export const moveCycleToReady = (input: CycleMoveInput) => moveCycle(input, 'ready');
/** A cycle dispute was sent: ready -> sent once all are, audited. */
export const moveCycleToSentIfComplete = (input: CycleMoveInput) => moveCycle(input, 'sent');

export type DisputeCycleDetail = {
  id: string;
  clientId: string;
  serviceEngagementId: string | null;
  cycleNumber: number;
  status: string;
  selection: SelectionEntry[];
  client: { id: string; first_name: string | null; last_name: string | null; email: string | null; phone: null; status: string | null };
};

/** One cycle with its parsed selection and its client's display name, or null. */
export async function loadDisputeCycle(cycleId: string): Promise<DisputeCycleDetail | null> {
  const [row] = await db
    .select({
      id: disputeCycles.id,
      clientId: disputeCycles.clientId,
      serviceEngagementId: disputeCycles.serviceEngagementId,
      cycleNumber: disputeCycles.cycleNumber,
      status: disputeCycles.status,
      itemSelection: disputeCycles.itemSelection,
      firstName: clients.firstName,
      lastName: clients.lastName,
      email: clients.email,
      clientStatus: clients.status,
    })
    .from(disputeCycles)
    .innerJoin(clients, eq(clients.id, disputeCycles.clientId))
    .where(eq(disputeCycles.id, cycleId))
    .limit(1);
  if (!row) return null;
  const name = decryptClientName(row.firstName, row.lastName);
  return {
    id: row.id,
    clientId: row.clientId,
    serviceEngagementId: row.serviceEngagementId,
    cycleNumber: row.cycleNumber,
    status: row.status,
    selection: parseSelection(row.itemSelection),
    client: { id: row.clientId, first_name: name.firstName || null, last_name: name.lastName || null, email: row.email, phone: null, status: row.clientStatus },
  };
}

export type NextRoundView = {
  engagement_id: string | null;
  cycle_id: string | null;
  cycle_number: number | null;
  items: Array<{
    negative_item_id: string;
    item_kind?: string;
    item_id?: string;
    creditor_name: string | null;
    item_type: string | null;
    bureaus: SpecificBureau[];
    reason_code: string;
    reason_text: string;
    evidence_document_ids: string[];
    added_by_id: string;
    added_at: string;
  }>;
  counts: { items: number; letters: number };
};

async function buildView(clientId: string, engagementId: string | null, draft: DraftCycle | null): Promise<NextRoundView> {
  if (!draft) return { engagement_id: engagementId, cycle_id: null, cycle_number: null, items: [], counts: { items: 0, letters: 0 } };
  const { selection } = draft;
  const tradelineIds = selection.filter((entry) => !entry.itemKind || entry.itemKind === 'tradeline').map((entry) => entry.itemId || entry.negativeItemId);
  const personalIds = selection.filter((entry) => entry.itemKind === 'personal_info').map((entry) => entry.itemId || entry.negativeItemId);
  const inquiryIds = selection.filter((entry) => entry.itemKind === 'inquiry').map((entry) => entry.itemId || entry.negativeItemId);
  const effective = tradelineIds.length === 0
    ? []
    : await loadEffectiveNegativeItems({ ids: tradelineIds }, { includeNotDisputing: true });
  // Only the client's own items lend their names; an entry naming another client's item shows none.
  const byId = new Map(effective.filter((item) => item.clientId === clientId).map((item) => [item.id, item]));
  const [personalRows, inquiryRows] = await Promise.all([
    personalIds.length ? db.select({ id: personalInfoDisputes.id, value: personalInfoDisputes.value, type: personalInfoDisputes.type }).from(personalInfoDisputes).where(and(eq(personalInfoDisputes.clientId, clientId), inArray(personalInfoDisputes.id, personalIds))) : [],
    inquiryIds.length ? db.select({ id: inquiryDisputes.id, creditorName: inquiryDisputes.creditorName }).from(inquiryDisputes).where(and(eq(inquiryDisputes.clientId, clientId), inArray(inquiryDisputes.id, inquiryIds))) : [],
  ]);
  const personalById = new Map(personalRows.map(item => [item.id, item]));
  const inquiryById = new Map(inquiryRows.map(item => [item.id, item]));
  return {
    engagement_id: engagementId,
    cycle_id: draft.id,
    cycle_number: draft.cycleNumber,
    items: selection.map((entry) => {
      const item = byId.get(entry.negativeItemId);
      const itemId = entry.itemId || entry.negativeItemId;
      const personal = personalById.get(itemId);
      const inquiry = inquiryById.get(itemId);
      const agency = entry.itemKind === 'secondary_bureau' ? getSecondaryBureau(itemId) : null;
      return {
        negative_item_id: entry.negativeItemId,
        item_kind: entry.itemKind,
        item_id: entry.itemId,
        creditor_name: item?.creditorName ?? agency?.name
          ?? (inquiry ? readableCreditorName(inquiry.creditorName) : personal ? PERSONAL_INFORMATION_NAME : null),
        item_type: item?.itemType ?? personal?.type ?? (inquiry ? 'inquiry' : agency ? 'secondary_bureau' : null),
        bureaus: entry.bureaus,
        reason_code: entry.reasonCode,
        reason_text: entry.reasonText,
        evidence_document_ids: entry.evidenceDocumentIds,
        added_by_id: entry.addedById,
        added_at: entry.addedAt,
      };
    }),
    counts: trayCounts(selection),
  };
}

/**
 * The client's next-round list for the tray and panel, with effective (decrypted, corrected)
 * creditor names. With `reportId`, the engagement is resolved exactly as `addToNextRound` resolves
 * it for that report's items (404 when the report is not the client's). Without it, the draft of
 * the primary active engagement that has one.
 */
export async function loadNextRound(
  clientId: string,
  options: { reportId?: string } = {},
): Promise<NextRoundView | Rejected<404, 'NOT_FOUND'>> {
  if (options.reportId) {
    const [report] = await db
      .select({ serviceEngagementId: creditReports.serviceEngagementId })
      .from(creditReports)
      .where(and(eq(creditReports.id, options.reportId), eq(creditReports.clientId, clientId)))
      .limit(1);
    if (!report) return refuse(404, 'NOT_FOUND', 'Report not found');
    const engagementId = await roundEngagementFor(db, clientId, report.serviceEngagementId);
    return buildView(clientId, engagementId, engagementId ? await loadDraftCycle(engagementId) : null);
  }

  const shown = await findShownDraft(db, clientId);
  return buildView(clientId, shown?.engagementId ?? null, shown);
}
