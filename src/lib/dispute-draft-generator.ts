import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { db } from '@/db/client';
import { encryptCreditorName } from '@/lib/db-encryption';
import { disputeLetterRevisions, disputes, evidencePackets } from '@/db/schema';
import type { NextResponse } from 'next/server';
import { lockRestorationEngagementShared, soleActiveRestorationEngagementId } from '@/lib/engagement-active';
import type { LetterLintFinding } from '@/lib/letter-lint';
import type { Selection } from '@/lib/letter-library-selector';
import type { LetterRevisionSource } from '@/lib/dispute-letter-workflow';
import type { DisputePolicyDecision } from '@/lib/dispute-policy-decision';
import { encryptDisputeData } from '@/lib/db-encryption';
import type { BureauLetterFacts } from '@/lib/bureau-letter-templates';

export interface DraftItemSnapshotInput {
  /** The item this entry covers. Recorded so a combined letter's dispute can be matched to its items later. */
  id?: string | null;
  kind: 'tradeline' | 'personal' | 'personal_info' | 'inquiry' | 'secondary_bureau';
  bureau?: string | null;
  creditorName?: string | null;
  originalCreditor?: string | null;
  accountNumber?: string | null;
  itemType?: string | null;
  amount?: number | null;
  dateReported?: string | null;
  inquiryDate?: string | null;
  bureauTemplateFacts?: BureauLetterFacts;
}

/** Thrown by `persistGeneratedDisputeDraft` when the engagement lock refuses; the route sends `response` (409). */
export class DisputeEngagementRefusedError extends Error {
  constructor(readonly response: NextResponse) {
    super('The service engagement refused this dispute');
  }
}

export interface PersistGeneratedDisputeDraftInput {
  draftId?: string;
  clientId: string;
  /**
   * Set only when the dispute is created already sent or submitted: the engagement is locked FOR SHARE as the first
   * statement of the write transaction and re-checked (active, the client's own, credit restoration), so a client
   * cancellation cannot commit between the route's check and this write. Lock order: engagement, then dispute insert.
   */
  lockEngagement?: { engagementId: string; clientId: string };
  serviceEngagementId?: string | null;
  /** The next-round list (dispute cycle) the letter was generated from; omitted leaves it unchanged. */
  disputeCycleId?: string | null;
  negativeItemId?: string | null;
  itemKind?: 'tradeline' | 'personal_info' | 'inquiry' | 'secondary_bureau';
  itemId?: string | null;
  bureau: string;
  disputeReason: string;
  disputeType: string;
  round: number;
  reasonCodes: string[];
  /** The server's decision (`decideDisputePolicy`); never caller-supplied. */
  policyDecision: DisputePolicyDecision;
  escalationPath?: string | null;
  methodology?: string | null;
  letterContent: string;
  letterTemplateId?: string | null;
  /** True only when the persisted letter is the provider's draft, not a template fallback. */
  generatedByAi: boolean;
  creditorName?: string | null;
  accountNumber?: string | null;
  items: DraftItemSnapshotInput[];
  lintFindings?: LetterLintFinding[];
  selection?: Selection | null;
  actorUserId?: string | null;
  priorDisputeId?: string | null;
  analysisConfidence?: number | null;
  autoSelected?: boolean;
  status?: string | null;
  revisionSource?: LetterRevisionSource;
  /** Confirmed high-risk packets the letter relies on. Unlinked ones are linked to this dispute. */
  evidencePacketIds?: string[];
  enclosureIds?: string[];
  /** The Finding sentences the letter cites; a later letter needs a New Fact beyond these. */
  citedFindings?: string[];
  /** Undefined keeps the stored date (a regeneration); null clears it. */
  dunningNoticeDate?: Date | null;
  bureauTemplateFacts?: BureauLetterFacts;
}

export interface PersistedDisputeDraft {
  disputeId: string;
  revision: number;
  /** The engagement the dispute is tied to: the named one, the stored one on a regeneration, else the sole active one. */
  serviceEngagementId: string | null;
}

function maskAccountNumber(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const lastFour = value.replace(/\D/g, '').slice(-4);
  return lastFour ? `****${lastFour}` : undefined;
}

export function buildLetterContextSnapshot(input: {
  reasonCodes: string[];
  items: DraftItemSnapshotInput[];
  bureauTemplateFacts?: BureauLetterFacts;
}): string {
  const encryptedFacts = input.bureauTemplateFacts
    ? String(encryptDisputeData({ disputedFields: JSON.stringify(input.bureauTemplateFacts) }).disputedFields || '')
    : undefined;
  return JSON.stringify({
    version: 1,
    reasonCodes: input.reasonCodes,
    identityTheftFlag: input.reasonCodes.includes('identity_theft'),
    items: input.items.map(item => ({
      id: item.id || undefined,
      kind: item.kind,
      bureau: item.bureau || undefined,
      creditorName: item.creditorName || undefined,
      originalCreditor: item.originalCreditor || undefined,
      accountNumber: maskAccountNumber(item.accountNumber),
      itemType: item.itemType || undefined,
      amount: item.amount ?? undefined,
      dateReported: item.dateReported || item.inquiryDate || undefined,
      ...(item.bureauTemplateFacts
        ? { bureauTemplateFacts: String(encryptDisputeData({ disputedFields: JSON.stringify(item.bureauTemplateFacts) }).disputedFields || '') }
        : {}),
    })),
    ...(encryptedFacts ? { bureauTemplateFacts: encryptedFacts } : {}),
  });
}

export function buildGenerationMetadata(selection?: Selection | null): string {
  return JSON.stringify({
    libraryId: selection?.chosen?.id || null,
    selectionScore: selection?.score || 0,
    rationale: selection?.rationale || [],
    runnersUp: selection?.runnersUp || [],
  });
}

function draftValues(input: PersistGeneratedDisputeDraftInput, now: Date) {
  const storedTemplateFacts = input.bureauTemplateFacts ?? (input.items.some(item => item.bureauTemplateFacts)
    ? { items: input.items.reduce<Record<string, BureauLetterFacts>>((facts, item) => {
      if (item.id && item.bureauTemplateFacts) facts[item.id] = item.bureauTemplateFacts;
      return facts;
    }, {}) } as unknown as BureauLetterFacts
    : undefined);
  return {
    clientId: input.clientId,
    serviceEngagementId: input.serviceEngagementId || null,
    // Only when given: a regeneration without a cycle must not detach the dispute from its round.
    ...(input.disputeCycleId !== undefined ? { disputeCycleId: input.disputeCycleId } : {}),
    negativeItemId: input.negativeItemId || null,
    itemKind: input.itemKind || 'tradeline',
    itemId: input.itemId || input.negativeItemId || null,
    bureau: input.bureau,
    disputeReason: input.disputeReason,
    disputeType: input.disputeType,
    status: input.status || 'draft',
    round: input.round,
    reasonCodes: JSON.stringify(input.reasonCodes),
    citedFindings: input.citedFindings && input.citedFindings.length > 0 ? JSON.stringify(input.citedFindings) : null,
    policyDecision: JSON.stringify(input.policyDecision),
    ...(input.enclosureIds && { evidenceDocumentIds: JSON.stringify(input.enclosureIds) }),
    escalationPath: input.escalationPath || null,
    letterContent: input.letterContent,
    letterContextSnapshot: buildLetterContextSnapshot({
      reasonCodes: input.reasonCodes,
      items: input.items,
      bureauTemplateFacts: input.bureauTemplateFacts,
    }),
    ...(storedTemplateFacts
      ? { disputedFields: String(encryptDisputeData({ disputedFields: JSON.stringify(storedTemplateFacts) }).disputedFields || '') }
      : {}),
    letterTemplateId: input.letterTemplateId || input.selection?.chosen?.id || null,
    generatedByAi: input.generatedByAi,
    methodology: input.methodology || null,
    priorDisputeId: input.priorDisputeId || null,
    analysisConfidence: input.analysisConfidence ?? null,
    autoSelected: input.autoSelected ?? false,
    creditorName: encryptCreditorName(input.creditorName),
    accountNumber: maskAccountNumber(input.accountNumber) || null,
    // Only when given: undefined keeps the recorded date (a regeneration), and only an explicit null clears it.
    ...(input.dunningNoticeDate !== undefined ? { dunningNoticeDate: input.dunningNoticeDate } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Drafts created without an engagement are bound to the client's sole active credit restoration engagement so that
 * marking them sent later passes the engagement gate. On its own connection it runs before the write transaction and
 * never fails creation: a lookup problem leaves the dispute unbound. In a caller's transaction it uses that connection,
 * and a failure propagates, because the failed statement has already aborted the transaction.
 */
async function defaultEngagementId(clientId: string, transaction?: Parameters<Parameters<typeof db.transaction>[0]>[0]): Promise<string | null> {
  if (transaction) return soleActiveRestorationEngagementId(transaction, clientId);
  try {
    return await soleActiveRestorationEngagementId(db, clientId);
  } catch {
    return null;
  }
}

export async function persistGeneratedDisputeDraft(
  input: PersistGeneratedDisputeDraftInput,
  /** Set to write inside a transaction the caller already holds (the escalation runner). */
  transaction?: Parameters<Parameters<typeof db.transaction>[0]>[0],
): Promise<PersistedDisputeDraft> {
  if (!input.letterContent.trim()) throw new Error('Generated letter content is required');
  if (input.items.length === 0) throw new Error('At least one dispute item is required');
  if (!input.policyDecision?.approved) throw new Error('An approved dispute policy decision is required');

  const now = new Date();
  const generationMetadata = buildGenerationMetadata(input.selection);
  const lintFindings = input.lintFindings ? JSON.stringify(input.lintFindings) : null;

  // N5: resolved before the transaction. N3: a regeneration keeps the stored engagement when the input omits one.
  const defaultEngagement = input.serviceEngagementId ? null : await defaultEngagementId(input.clientId, transaction);

  const write = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]): Promise<PersistedDisputeDraft> => {
    if (input.lockEngagement) {
      const refusal = await lockRestorationEngagementShared(tx, input.lockEngagement.engagementId, input.lockEngagement.clientId);
      if (refusal) throw new DisputeEngagementRefusedError(refusal);
    }
    const existing = input.draftId
      ? (await tx
          .select({ id: disputes.id, status: disputes.status, serviceEngagementId: disputes.serviceEngagementId })
          .from(disputes)
          .where(eq(disputes.id, input.draftId))
          .limit(1))[0]
      : undefined;

    if (existing && existing.status !== 'draft' && existing.status !== 'ready') {
      throw new Error('Cannot regenerate a submitted dispute draft');
    }

    const disputeId = existing?.id || input.draftId || randomUUID();
    let revision = 1;

    if (existing) {
      const [lastRevision] = await tx
        .select({ revision: disputeLetterRevisions.revision })
        .from(disputeLetterRevisions)
        .where(eq(disputeLetterRevisions.disputeId, disputeId))
        .orderBy(desc(disputeLetterRevisions.revision))
        .limit(1);
      revision = (lastRevision?.revision || 0) + 1;
    }
    const values = draftValues(
      input.serviceEngagementId
        ? input
        : { ...input, serviceEngagementId: existing ? existing.serviceEngagementId ?? defaultEngagement : defaultEngagement },
      now,
    );
    // The packet belongs to its first dispute. Snapshot the confirmed files for every bureau.
    if (input.evidencePacketIds?.length) {
      const packets = await tx.select({ documentIds: evidencePackets.documentIds }).from(evidencePackets)
        .where(and(eq(evidencePackets.clientId, input.clientId), inArray(evidencePackets.id, input.evidencePacketIds)));
      if (packets.length !== new Set(input.evidencePacketIds).size) throw new Error('Evidence packet unavailable');
      const ids = new Set(input.enclosureIds);
      for (const packet of packets) {
        for (const id of z.array(z.string().min(1)).parse(JSON.parse(packet.documentIds))) ids.add(id);
      }
      values.evidenceDocumentIds = JSON.stringify([...ids]);
    }
    const boundEngagementId = values.serviceEngagementId;
    if (existing) {
      await tx.update(disputes).set(values).where(eq(disputes.id, disputeId));
    } else {
      await tx.insert(disputes).values({ id: disputeId, ...values });
    }

    await tx.insert(disputeLetterRevisions).values({
      id: randomUUID(),
      disputeId,
      revision,
      content: input.letterContent,
      source: input.revisionSource || 'generated',
      lintFindings,
      generationMetadata,
      warningsAcknowledged: false,
      acknowledgedBy: null,
      createdBy: input.actorUserId || null,
      createdAt: now,
    });

    if (input.evidencePacketIds && input.evidencePacketIds.length > 0) {
      // A packet keeps its first dispute: one item claim can back several bureau letters.
      await tx
        .update(evidencePackets)
        .set({ disputeId, updatedAt: now })
        .where(and(eq(evidencePackets.clientId, input.clientId), inArray(evidencePackets.id, input.evidencePacketIds), isNull(evidencePackets.disputeId)));
    }

    return { disputeId, revision, serviceEngagementId: boundEngagementId };
  };
  return transaction ? write(transaction) : db.transaction(write);
}
