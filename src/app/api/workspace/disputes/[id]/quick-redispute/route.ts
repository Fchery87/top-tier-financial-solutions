import { lintRefusalBody } from '@/lib/letter-rendering/lint-refusal';
import { clientArchivedResponse } from '@/lib/client-workspace/client-active';
import { NextRequest, NextResponse } from 'next/server';
import { loadTypedSubject, type TypedSubject } from '@/lib/disputes/typed-subject';
import { PERSONAL_INFO_UNREADABLE_BODY } from '@/lib/disputes/personal-info-refusal';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { db } from '@/db/client';
import { disputes, clients } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { generateUniqueDisputeLetter } from '@/lib/ai-letter-generator';
import { selectLibraryForGeneration } from '@/lib/letter-generation-library';
import { requireLatestApprovedReportForClient } from '@/lib/parser-review-gate';
import { createDisputeDraft, disputeRefusalResponse } from '@/lib/disputes/create-and-submit';
import { loadEffectiveAccountNumber } from '@/lib/disputes/effective-account-number';
import { loadEvidenceDocuments } from '@/lib/client-documents/evidence';
import { DOCUMENT_TYPE_LABELS } from '@/lib/dispute-evidence';
import { isCompanyDispute } from '@/lib/dispute-policy-decision';
import { decideHighRiskClaims, highRiskConfirmationRequiredBody } from '@/lib/high-risk-claim-gate';
import { decideEscalation, loadDisputeChain } from '@/lib/dispute-escalation-decision';
import { findAwaitingClientConfirmation } from '@/lib/dispute-evidence';
import { getResponseReviewRecommendation } from '@/lib/response-review-recommendation';
import { citedInChain, loadNewFacts } from '@/lib/new-facts';
import { bureauMailingAddress } from '@/lib/bureau-address';
import { bureauLetterReasons } from '@/lib/disputes/bureau-letter-reasons';
import { BureauTemplateRefusedError, bureauItemLabel } from '@/lib/bureau-letter-templates';
import { loadBureauLetterFacts, prepareBureauLetter } from '@/lib/disputes/bureau-letter-facts';
import { TEMPLATE_USED_NOTICE } from '@/lib/letter-generation-notice';
import { logServerEvent } from '@/lib/server-logger';
import { loadEffectiveNegativeItems, NOT_DISPUTABLE_BODY } from '@/lib/report-view/effective-items';
import { letterIdentityIncompleteBody, tryLoadLetterConsumerIdentity } from '@/lib/letter-consumer-identity';

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;

  try {
    const [currentDispute] = await db.select().from(disputes).where(eq(disputes.id, id)).limit(1);
    if (!currentDispute) {
      return NextResponse.json({ error: 'Dispute not found' }, { status: 404 });
    }

    const archived = await clientArchivedResponse(currentDispute.clientId);
    if (archived) return archived;

    if (isCompanyDispute(currentDispute)) {
      return NextResponse.json({
        error: 'This letter went to a creditor or collector, so it cannot be escalated to a credit bureau. Follow up with the company, or start a new bureau dispute for the item.',
        code: 'COMPANY_LETTER',
      }, { status: 409 });
    }

    if (currentDispute.outcome !== 'verified' && currentDispute.outcome !== 'no_response') {
      return NextResponse.json({ error: 'A verified or no-response review is required before creating a next-cycle draft' }, { status: 400 });
    }

    if (currentDispute.outcome === 'verified' && (!currentDispute.responseReceivedAt || !currentDispute.responseDocumentUrl)) {
      return NextResponse.json({ error: 'Verified escalation requires a completed response review with evidence' }, { status: 400 });
    }

    if (currentDispute.outcome === 'no_response') {
      if (!currentDispute.responseDeadline || currentDispute.responseDeadline > new Date()) {
        return NextResponse.json({
          error: 'No-response escalation is available only after the response deadline has elapsed',
        }, { status: 400 });
      }
    }

    const newFacts = currentDispute.outcome === 'verified' && currentDispute.negativeItemId
      ? await loadNewFacts({
        clientId: currentDispute.clientId,
        negativeItemId: currentDispute.negativeItemId,
        bureau: currentDispute.bureau,
        cited: citedInChain(await loadDisputeChain(currentDispute.id)),
      })
      : [];
    const recommendation = getResponseReviewRecommendation({
      outcome: currentDispute.outcome,
      currentRound: currentDispute.round || 1,
      bureau: currentDispute.bureau,
      newFacts: newFacts.map(fact => fact.description),
    });
    if (recommendation.kind !== 'create_next_draft') {
      return NextResponse.json({ error: 'This response outcome does not recommend a next-cycle draft' }, { status: 400 });
    }
    const escalationPlan = recommendation.plan;

    const [existingChild] = await db
      .select({ id: disputes.id })
      .from(disputes)
      .where(eq(disputes.priorDisputeId, currentDispute.id))
      .limit(1);
    if (existingChild) {
      return NextResponse.json({ error: 'A next-cycle draft already exists for this response review' }, { status: 409 });
    }

    const [client] = await db.select().from(clients).where(eq(clients.id, currentDispute.clientId)).limit(1);
    // Round-0 and secondary-bureau disputes have no negative item: their subject is loaded by kind and item id.
    const itemKind = currentDispute.itemKind ?? 'tradeline';
    const [negativeItem] = itemKind === 'tradeline' && currentDispute.negativeItemId
      ? await loadEffectiveNegativeItems({ ids: [currentDispute.negativeItemId] }, { includeNotDisputing: true })
      : [];

    if (!client || (itemKind === 'tradeline' ? !negativeItem : !currentDispute.itemId)) {
      return NextResponse.json({ error: 'Client or dispute item missing for escalation' }, { status: 400 });
    }
    // A not-disputing item never gets a next-round draft.
    if (negativeItem?.disposition === 'not_disputing') {
      return NextResponse.json(NOT_DISPUTABLE_BODY, { status: 409 });
    }
    let typed: TypedSubject | null = null;
    if (itemKind !== 'tradeline') {
      const subject = await loadTypedSubject(currentDispute.clientId, itemKind, currentDispute.itemId!);
      if (subject === 'not_found') return NextResponse.json({ error: 'Dispute item not found' }, { status: 404 });
      if (subject === 'unreadable') {
        return NextResponse.json(itemKind === 'personal_info' ? PERSONAL_INFO_UNREADABLE_BODY : { error: 'The stored creditor name cannot be read' }, { status: 422 });
      }
      typed = subject;
      if (itemKind === 'personal_info') {
        await recordSensitiveRead(db, {
          actorUserId: adminUser.id,
          route: '/api/workspace/disputes/[id]/quick-redispute',
          requestId: _request.headers.get('x-request-id') ?? crypto.randomUUID(),
          kind: 'client_record',
          clientId: currentDispute.clientId,
        });
      }
    }
    const itemId = negativeItem?.id ?? currentDispute.itemId!;

    const reportGate = await requireLatestApprovedReportForClient(currentDispute.clientId);
    if (!reportGate.allowed) {
      return NextResponse.json(
        { error: reportGate.reason || 'The latest credit report must be approved before creating a re-dispute.' },
        { status: 409 }
      );
    }

    const awaitingConfirmation = await findAwaitingClientConfirmation(currentDispute.id);
    if (awaitingConfirmation) {
      return NextResponse.json({ error: 'High-risk evidence packet is awaiting client confirmation' }, { status: 409 });
    }

    if (escalationPlan.targetRecipient === 'cfpb') {
      // A CFPB packet is built around one tradeline, as POST /api/workspace/disputes requires.
      if (itemKind !== 'tradeline') {
        return NextResponse.json({ error: 'CFPB generation requires exactly one item per eligible CRA predecessor', reason: 'one_item_required' }, { status: 409 });
      }
      const decision = decideEscalation({
        plan: escalationPlan,
        history: await loadDisputeChain(currentDispute.id),
      });
      if (decision.kind === 'blocked') {
        return NextResponse.json({ error: decision.message, reason: decision.eligibility.reason, eligible_at: decision.eligibility.eligibleAt?.toISOString() || null }, { status: 409 });
      }
    }
    if (escalationPlan.targetRecipient === 'bureau' && !bureauMailingAddress(currentDispute.bureau)) {
      return NextResponse.json({ error: 'Unknown bureau' }, { status: 400 });
    }
    const letterReasons = escalationPlan.targetRecipient === 'bureau' && negativeItem
      ? await bureauLetterReasons({ clientId: currentDispute.clientId, itemIds: [negativeItem.id], bureau: currentDispute.bureau, round: escalationPlan.nextRound, reasonCodes: escalationPlan.reasonCodes })
      : { reasonCodes: escalationPlan.reasonCodes, metro2Violations: undefined, findingsByItem: {} as Record<string, string[]> };
    // A high-risk code needs the item's client-confirmed packet (ADR 0001).
    const claimDecision = await decideHighRiskClaims({
      clientId: currentDispute.clientId,
      reasonCodes: letterReasons.reasonCodes,
      // An evidence packet cannot yet name a secondary-bureau item, so a high-risk code stays blocked for one.
      items: itemKind === 'secondary_bureau' ? [] : [{ kind: itemKind, id: itemId }],
      recipient: { targetRecipient: escalationPlan.targetRecipient, disputeType: escalationPlan.disputeType, methodology: escalationPlan.methodology },
    });
    if (claimDecision.kind === 'confirmation_required') {
      return NextResponse.json(highRiskConfirmationRequiredBody(claimDecision.blockers), { status: 409 });
    }
    if (claimDecision.kind === 'not_approved') {
      return NextResponse.json(
        { error: 'Dispute policy decision was not approved', violations: claimDecision.violations },
        { status: 400 }
      );
    }
    const { policyDecision, evidencePacketIds } = claimDecision;

    const identityResult = await tryLoadLetterConsumerIdentity(currentDispute.clientId);
    if (!identityResult.ok) {
      return NextResponse.json(letterIdentityIncompleteBody(identityResult.error), { status: 409 });
    }

    // The account number is the linked credit account's Effective Value (staff corrections applied).
    const accountNumber = negativeItem ? await loadEffectiveAccountNumber(negativeItem.id) : null;
    const creditorName = negativeItem?.creditorName ?? typed!.creditorName;
    const dateReported = (negativeItem ? negativeItem.dateReported : typed!.dateReported)?.toISOString();

    // A bureau letter is written from the recorded history of the item; a refusal is raised before anything is generated.
    const itemType = negativeItem?.itemType ?? typed!.itemType;
    const prepared = escalationPlan.targetRecipient === 'bureau'
      ? await prepareBureauLetter({
        clientId: currentDispute.clientId,
        bureau: currentDispute.bureau,
        items: [{ id: itemId, kind: itemKind, label: bureauItemLabel({ kind: itemKind, creditorName, itemType }), name: creditorName, itemType }],
        findingsByItem: letterReasons.findingsByItem,
        requestedDisputeType: escalationPlan.disputeType,
        round: escalationPlan.nextRound,
        reasonCodes: escalationPlan.reasonCodes,
        now: new Date(),
      })
      : null;
    // A CFPB complaint states the recorded history; it is never refused for it.
    const cfpbFacts = escalationPlan.targetRecipient === 'cfpb'
      ? (await loadBureauLetterFacts({
        clientId: currentDispute.clientId,
        bureau: currentDispute.bureau,
        items: [{ id: itemId, kind: itemKind, label: bureauItemLabel({ kind: itemKind, creditorName, itemType }) }],
        reasonCodes: escalationPlan.reasonCodes,
        now: new Date(),
      })).facts[itemId]
      : undefined;

    // The template writes a follow-up and a complaint, so no library letter is credited.
    const librarySelection = prepared?.followUp || cfpbFacts ? undefined : await selectLibraryForGeneration({
      round: escalationPlan.nextRound,
      targetRecipient: escalationPlan.targetRecipient,
      bureau: currentDispute.bureau,
      itemType: negativeItem?.itemType ?? typed!.itemType,
      reasonCodes: letterReasons.reasonCodes,
      methodology: escalationPlan.methodology,
    });

    // A new-evidence letter encloses the client's evidence documents that make it a new fact.
    const enclosureIds = escalationPlan.disputeType === 'new_evidence'
      ? [...new Set([...newFacts.flatMap(fact => fact.documentIds ?? []), ...(prepared?.documentIds ?? [])])]
      : prepared?.documentIds ?? [];
    const enclosures = enclosureIds.length === 0
      ? []
      : (await loadEvidenceDocuments({ id: currentDispute.clientId }, enclosureIds)).map(doc => ({
        documentType: doc.fileType || 'other',
        documentName: DOCUMENT_TYPE_LABELS[doc.fileType as keyof typeof DOCUMENT_TYPE_LABELS] || doc.fileName,
      }));

    const generation = await generateUniqueDisputeLetter({
      disputeType: escalationPlan.disputeType,
      round: escalationPlan.nextRound,
      targetRecipient: escalationPlan.targetRecipient,
      methodology: escalationPlan.methodology,
      clientData: identityResult.identity,
      itemData: {
        creditorName,
        originalCreditor: negativeItem?.originalCreditor || undefined,
        accountNumber: accountNumber || undefined,
        itemType: negativeItem?.itemType ?? typed!.itemType,
        amount: negativeItem?.amount || undefined,
        dateReported,
        disputedValue: typed?.disputedValue,
        bureau: currentDispute.bureau,
        kind: itemKind,
        bureauFacts: prepared?.facts[itemId] ?? cfpbFacts,
      },
      reasonCodes: letterReasons.reasonCodes,
      // The bureau templates state the history and new facts themselves.
      customReason: escalationPlan.targetRecipient === 'bureau' ? undefined : escalationPlan.letterDetail,
      demandDeletion: escalationPlan.disputeType === 'demand_deletion',
      metro2Violations: letterReasons.metro2Violations,
      enclosures,
      librarySelection,
    });

    const persistedDraft = await createDisputeDraft({
      // The re-dispute stays on the engagement the prior letter was written under.
      serviceEngagementId: currentDispute.serviceEngagementId,
      citedFindings: letterReasons.metro2Violations,
      clientId: currentDispute.clientId,
      negativeItemId: negativeItem ? currentDispute.negativeItemId : null,
      itemKind,
      itemId,
      bureau: currentDispute.bureau,
      disputeReason: escalationPlan.customReason,
      disputeType: escalationPlan.disputeType,
      round: escalationPlan.nextRound,
      escalationPath: escalationPlan.targetRecipient,
      letterContent: generation.letter,
      generatedByAi: generation.source === 'ai',
      creditorName,
      accountNumber,
      methodology: escalationPlan.methodology,
      reasonCodes: letterReasons.reasonCodes,
      policyDecision,
      priorDisputeId: currentDispute.id,
      enclosureIds,
      analysisConfidence: currentDispute.analysisConfidence,
      autoSelected: currentDispute.autoSelected ?? false,
      items: [{
        id: itemId,
        kind: itemKind,
        bureauTemplate: prepared?.templates[itemId],
        bureau: currentDispute.bureau,
        creditorName,
        originalCreditor: negativeItem?.originalCreditor ?? null,
        accountNumber,
        itemType: negativeItem?.itemType ?? typed!.itemType,
        amount: negativeItem?.amount ?? null,
        dateReported,
      }],
      selection: librarySelection,
      actorUserId: adminUser.id,
      evidencePacketIds: escalationPlan.disputeType === 'new_evidence'
        ? [...new Set([...evidencePacketIds, ...newFacts.flatMap(fact => fact.evidencePacketId ? [fact.evidencePacketId] : []), ...(prepared?.evidencePacketIds ?? [])])]
        : [...new Set([...evidencePacketIds, ...(prepared?.evidencePacketIds ?? [])])],
    });

    // This path asks for AI; say when the template wrote the letter instead.
    const warnings = [...(prepared?.warnings ?? []), ...(prepared?.followUp || cfpbFacts ? [TEMPLATE_USED_NOTICE] : [])];

    const [created] = await db.select().from(disputes).where(eq(disputes.id, persistedDraft.disputeId)).limit(1);

    return NextResponse.json({
      message: 'Escalation dispute created',
      dispute: {
        id: created.id,
        round: created.round,
        dispute_type: created.disputeType,
        status: created.status,
      },
      generation_source: generation.source,
      generation_failure_reason: generation.failureReason ?? null,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  } catch (error) {
    if (error instanceof BureauTemplateRefusedError) {
      return NextResponse.json({ error: error.message, code: error.code, missing_fact: error.missingFact }, { status: 422 });
    }
    if (isLetterLintBlockedError(error)) {
      return NextResponse.json(lintRefusalBody(error), { status: 422 });
    }
    const refusal = disputeRefusalResponse(error);
    if (refusal) return refusal;
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.id.quick.redispute.error', error: error });
    return NextResponse.json({ error: 'Failed to create quick re-dispute' }, { status: 500 });
  }
}

function isLetterLintBlockedError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'LETTER_LINT_BLOCKED';
}
