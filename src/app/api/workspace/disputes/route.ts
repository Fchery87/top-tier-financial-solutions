import { companyStrategyRefusal, goodwillCollectionRefusal } from '@/lib/disputes/strategy-recipient';
import { REASON_CODE_DESCRIPTIONS } from '@/lib/letter-rendering/letter-prompt-data';
import { lintRefusalBody } from '@/lib/letter-rendering/lint-refusal';
import { isCompanyDispute, isGoodwillRequest } from '@/lib/dispute-policy-decision';
import { clientArchivedResponse } from '@/lib/client-workspace/client-active';
import { NextRequest, NextResponse } from 'next/server';
import { checkSuppliedLetter } from '@/lib/letter-lint-context';
import { db } from '@/db/client';
import { disputes, clients, inquiryDisputes, personalInfoDisputes } from '@/db/schema';
import { loadEvidenceDocuments } from '@/lib/client-documents/evidence';
import { eq, and } from 'drizzle-orm';
import { generateUniqueDisputeLetter } from '@/lib/ai-letter-generator';
import { BureauTemplateRefusedError, bureauItemLabel } from '@/lib/bureau-letter-templates';
import { loadBureauLetterFacts, prepareBureauLetter } from '@/lib/disputes/bureau-letter-facts';
import { bureauLetterReasons } from '@/lib/disputes/bureau-letter-reasons';
import { TEMPLATE_USED_NOTICE } from '@/lib/letter-generation-notice';
import { deriveTargetRecipient } from '@/lib/dispute-policy-decision';
import { DOCUMENT_TYPE_LABELS } from '@/lib/dispute-evidence';
import { selectLibraryForGeneration } from '@/lib/letter-generation-library';
import { rateLimited } from '@/lib/rate-limit-middleware';
import { sensitiveLimiter } from '@/lib/rate-limit';
import { readableCreditorName, encryptDisputeData, decryptClientData, decryptPersonalInfoDisputeData, readableDecryptedValue, readableLetterContent, readableOptionalLetterContent, readableOptionalTextOrNotice, UNREADABLE_ACCOUNT_NUMBER_TEXT } from '@/lib/db-encryption';
import { PERSONAL_INFO_UNREADABLE_BODY } from '@/lib/disputes/personal-info-refusal';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import type { Capability } from '@/lib/capabilities';
import { getSecondaryBureau } from '@/lib/secondary-bureaus';
import { decideHighRiskClaims, highRiskConfirmationRequiredBody } from '@/lib/high-risk-claim-gate';
import { requireLatestApprovedReportForClient } from '@/lib/parser-review-gate';
import { createDisputeDraft, disputeRefusalResponse } from '@/lib/disputes/create-and-submit';
import { ACCOUNT_NUMBER_UNREADABLE_BODY, AccountNumberUnreadableError } from '@/lib/disputes/account-number-refusal';
import { loadEffectiveAccountNumber } from '@/lib/disputes/effective-account-number';
import { decideEscalation, loadDisputeChain } from '@/lib/dispute-escalation-decision';
import { logServerEvent } from '@/lib/server-logger';
import { loadClientNegativeItems, NEGATIVE_ITEM_NOT_FOUND_BODY, NOT_DISPUTABLE_BODY, type EffectiveNegativeItem } from '@/lib/report-view/effective-items';
import { letterIdentityIncompleteBody, tryLoadLetterConsumerIdentity, type LetterConsumerIdentity } from '@/lib/letter-consumer-identity';
import { isKnownBureauId, isSecondaryBureauId, typedDisputeItemSchema } from '@/lib/typed-dispute-items';
import { isInvalidDunningNoticeDate, parseDunningNoticeDate, type RecipientAddress } from '@/lib/non-bureau-dispute';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { RECIPIENT_NAME_MISMATCH_BODY, recipientNameMismatch, recipientAddressRequired, recipientNeedsAddress, resolveRecipientAddress } from '@/lib/recipient-address';

async function validateAdmin(capability: Capability) {
  return requireCapability(capability);
}

function isMissingColumnError(error: unknown): boolean {
  const code = (error as { code?: string })?.code || (error as { cause?: { code?: string } })?.cause?.code;
  const message = (error as { message?: string })?.message || '';
  return code === '42703' || message.includes('does not exist');
}

function safeDecryptClientName(client: { firstName: string; lastName: string } | null): string {
  if (!client) return 'Unknown';
  try {
    const decryptedClient = decryptClientData({ firstName: client.firstName, lastName: client.lastName });
    return `${decryptedClient.firstName} ${decryptedClient.lastName}`;
  } catch (error) {
    // Keep endpoint functional when ENCRYPTION_KEY is not configured in local/dev.
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.error', error: error });
    return 'Unknown';
  }
}

async function postHandler(request: NextRequest) {
  const adminUser = await validateAdmin('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  try {
    const body = await request.json();
    const { 
      clientId, 
      serviceEngagementId,
      negativeItemId, 
      itemKind,
      itemId,
      bureau, 
      disputeReason, 
      disputeType,
      methodology,
      evidenceDocumentIds,
      fcraSections,
      disputedFields,
      status,
      round,
      letterContent,
      trackingNumber,
      sentAt,
      responseChannel,
      scoreImpact,
      reasonCodes,
      escalationPath,
      targetRecipient,
      analysisConfidence,
      autoSelected,
      priorDisputeId,
      recipientAddress: inlineRecipientAddress,
      dunningNoticeDate,
      generationMethod,
      acknowledgeWarnings,
    } = body;

    const canonicalItemKind = itemKind || 'tradeline';
    const canonicalItemId = itemId || negativeItemId;
    if (!clientId || !bureau || !disputeReason) {
      return NextResponse.json(
        { error: 'Client ID, bureau, and dispute reason are required' },
        { status: 400 }
      );
    }
    if (generationMethod !== undefined && generationMethod !== 'ai' && generationMethod !== 'template') {
      return NextResponse.json({ error: 'generationMethod must be ai or template' }, { status: 400 });
    }
    const templateOnly = generationMethod !== 'ai';
    const strategyRefusal = companyStrategyRefusal({ methodology, disputeType, targetRecipient, escalationPath });
    if (strategyRefusal) {
      return NextResponse.json({ error: strategyRefusal }, { status: 400 });
    }
    if (isInvalidDunningNoticeDate(dunningNoticeDate)) {
      return NextResponse.json({ error: 'dunningNoticeDate must be a past or present date as YYYY-MM-DD' }, { status: 400 });
    }
    if (typeof dunningNoticeDate === 'string' && methodology !== 'debt_validation') {
      return NextResponse.json({ error: 'A collection notice date applies only to a debt-validation letter' }, { status: 400 });
    }

    if (!isKnownBureauId(bureau) || !typedDisputeItemSchema.shape.item_kind.safeParse(canonicalItemKind).success) {
      return NextResponse.json({ error: 'Invalid dispute item or bureau' }, { status: 400 });
    }
    if (canonicalItemKind === 'tradeline' && itemKind && !negativeItemId) {
      return NextResponse.json({ error: 'Tradeline disputes require negative_item_id' }, { status: 400 });
    }
    if (canonicalItemKind === 'secondary_bureau' && (!isSecondaryBureauId(canonicalItemId) || bureau !== canonicalItemId)) {
      return NextResponse.json({ error: 'Secondary-bureau disputes require a matching bureau ID' }, { status: 400 });
    }
    if (itemId && negativeItemId && itemId !== negativeItemId) {
      return NextResponse.json({ error: 'item_id and negative_item_id must identify the same item' }, { status: 400 });
    }
    if (canonicalItemKind !== 'tradeline' && negativeItemId) {
      return NextResponse.json({ error: 'negative_item_id is only valid for tradeline disputes' }, { status: 400 });
    }

    // A dispute is created as a draft. Marking it sent is external execution and goes through PUT /disputes/[id]
    // (engagement, Compliance Gate, Cancellation Window, Submission Tracking), never through creation.
    if (status === 'sent' || status === 'submitted' || (sentAt !== undefined && sentAt !== null && sentAt !== '')) {
      return NextResponse.json(
        { error: 'A dispute cannot be created as sent; create the draft, then mark it sent with submission tracking' },
        { status: 400 },
      );
    }

    const archived = await clientArchivedResponse(clientId);
    if (archived) return archived;

    // Reason codes are chosen by staff. They are never inferred from the
    // free-text dispute reason.
    const normalizedReasonCodes: string[] = Array.isArray(reasonCodes)
      // An unknown code is dropped, so it never counts as a reason.
      ? reasonCodes.filter((code: unknown): code is string => typeof code === 'string' && Object.hasOwn(REASON_CODE_DESCRIPTIONS, code))
      : [];
    // A goodwill letter asks a creditor for a courtesy and states no reason.
    if (normalizedReasonCodes.length === 0 && !isGoodwillRequest({ targetRecipient, escalationPath, disputeType, methodology })) {
      return NextResponse.json(
        { error: 'At least one reason code is required' },
        { status: 400 }
      );
    }

    const reportGate = await requireLatestApprovedReportForClient(clientId);
    if (!reportGate.allowed) {
      return NextResponse.json(
        { error: reportGate.reason || 'The latest credit report must be approved before creating disputes.' },
        { status: 409 }
      );
    }

    // A generated bureau letter about a tradeline cites the findings on record for it, as generate-letter does.
    const manualLetterContent = typeof letterContent === 'string' && letterContent ? letterContent : null;
    const findings = !manualLetterContent && canonicalItemKind === 'tradeline' && negativeItemId
      && deriveTargetRecipient({ targetRecipient, escalationPath, disputeType, methodology }) === 'bureau'
      ? await bureauLetterReasons({ clientId, itemIds: [negativeItemId], bureau, round: round ?? 1, reasonCodes: normalizedReasonCodes })
      : null;
    const letterReasonCodes = findings?.reasonCodes ?? normalizedReasonCodes;

    // Policy is decided here from the database; a caller-supplied
    // `policyDecision` or confirmation flag is never trusted (ADR 0001).
    const claimDecision = await decideHighRiskClaims({
      clientId,
      reasonCodes: letterReasonCodes,
      items: [{ kind: canonicalItemKind, id: canonicalItemId }],
      recipient: { targetRecipient, escalationPath, disputeType, methodology },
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
    const resolvedRecipient = policyDecision.targetRecipient;

    // Get client info
    const [client] = await db
      .select()
      .from(clients)
      .where(eq(clients.id, clientId))
      .limit(1);

    if (!client) {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }

    const enclosureIds: string[] = Array.isArray(evidenceDocumentIds)
      ? evidenceDocumentIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];
    if (enclosureIds.length > 0) {
      const ownedIds = new Set((await loadEvidenceDocuments({ id: client.id }, enclosureIds))
        .map(doc => doc.id));
      if (enclosureIds.some(id => !ownedIds.has(id))) {
        return NextResponse.json({ error: 'Evidence documents must belong to the client' }, { status: 400 });
      }
    }

    // Get negative item info if provided
    // Effective values (staff corrections applied, decrypted).
    let negativeItem: EffectiveNegativeItem | null = null;
    let typedItemData: { creditorName: string | null; disputedValue?: string | null; itemType: string; amount?: number | null; dateReported?: Date | null } | null = null;
    if (canonicalItemKind === 'tradeline' && negativeItemId) {
      // Only this client's item: another client's id is refused as not found.
      negativeItem = (await loadClientNegativeItems(clientId, [negativeItemId]))?.get(negativeItemId) ?? null;
      if (!negativeItem) {
        return NextResponse.json(NEGATIVE_ITEM_NOT_FOUND_BODY, { status: 404 });
      }
      if (negativeItem.disposition === 'not_disputing') {
        return NextResponse.json(NOT_DISPUTABLE_BODY, { status: 409 });
      }
      const goodwillRefusal = goodwillCollectionRefusal({ methodology, disputeType }, [negativeItem.itemType]);
      if (goodwillRefusal) return NextResponse.json({ error: goodwillRefusal }, { status: 400 });
    }
    if (canonicalItemKind === 'personal_info' || canonicalItemKind === 'inquiry') {
      const table = canonicalItemKind === 'personal_info' ? personalInfoDisputes : inquiryDisputes;
      const [owned] = await db.select().from(table)
        .where(and(eq(table.clientId, clientId), eq(table.id, canonicalItemId))).limit(1);
      if (!owned) return NextResponse.json({ error: 'Dispute item not found' }, { status: 404 });
      if (canonicalItemKind === 'personal_info') {
        const [personal] = await db.select().from(personalInfoDisputes)
          .where(and(eq(personalInfoDisputes.clientId, clientId), eq(personalInfoDisputes.id, canonicalItemId))).limit(1);
        if (!personal) return NextResponse.json({ error: 'Dispute item not found' }, { status: 404 });
        const decrypted = decryptPersonalInfoDisputeData(personal);
        const readableValue = readableDecryptedValue(decrypted.value);
        if (!readableValue) return NextResponse.json(PERSONAL_INFO_UNREADABLE_BODY, { status: 422 });
        await recordSensitiveRead(db, {
          actorUserId: adminUser.id,
          route: '/api/workspace/disputes',
          requestId: request.headers.get('x-request-id') ?? crypto.randomUUID(),
          kind: 'client_record',
          clientId,
        });
        // The disputed value is not an account number: it gets its own field and is never masked or stored as one.
        typedItemData = { creditorName: 'Personal Information', disputedValue: readableValue, itemType: decrypted.type };
      } else {
        const [inquiry] = await db.select().from(inquiryDisputes)
          .where(and(eq(inquiryDisputes.clientId, clientId), eq(inquiryDisputes.id, canonicalItemId))).limit(1);
        if (!inquiry) return NextResponse.json({ error: 'Dispute item not found' }, { status: 404 });
        const inquiryCreditorName = readableCreditorName(inquiry.creditorName);
        if (!inquiryCreditorName) return NextResponse.json({ error: 'The stored inquiry creditor cannot be read.' }, { status: 422 });
        typedItemData = { creditorName: inquiryCreditorName, itemType: inquiry.inquiryType || 'inquiry', dateReported: inquiry.inquiryDate };
      }
    }

    // The agency is the item of a secondary-bureau dispute.
    if (canonicalItemKind === 'secondary_bureau') {
      typedItemData = { creditorName: getSecondaryBureau(canonicalItemId)!.name, itemType: 'secondary_bureau' };
    }

    if (resolvedRecipient === 'cfpb') {
      if (typeof negativeItemId !== 'string' || !negativeItemId.trim()) {
        return NextResponse.json({ error: 'CFPB generation requires exactly one item per eligible CRA predecessor', reason: 'one_item_required' }, { status: 409 });
      }
      if (typeof priorDisputeId !== 'string' || !priorDisputeId.trim()) {
        return NextResponse.json({ error: 'A prior CRA dispute is required before CFPB generation', reason: 'missing_cra_dispute' }, { status: 409 });
      }
      const history = await loadDisputeChain(priorDisputeId);
      const decision = decideEscalation({
        history,
        plan: {
          nextRound: round ?? 1,
          targetRecipient: 'cfpb',
          disputeType: 'fcra_violation_notice',
          methodology: 'factual',
          reasonCodes: normalizedReasonCodes,
          customReason: disputeReason,
        },
      });
      if (decision.kind === 'blocked') {
        return NextResponse.json({ error: decision.message, reason: decision.eligibility.reason, eligible_at: decision.eligibility.eligibleAt?.toISOString() || null }, { status: 409 });
      }
      const craDispute = history.find(entry => entry.targetRecipient === 'bureau' && entry.sentAt !== null);
      if (
        !craDispute
        || history[0]?.clientId !== clientId
        || craDispute?.clientId !== clientId
        || craDispute.negativeItemId !== negativeItemId
      ) {
        return NextResponse.json({ error: 'The prior CRA dispute does not match this client and item' }, { status: 409 });
      }
    }

    let consumer: LetterConsumerIdentity | null = null;
    // A generated letter is written from the decrypted identity; a manual
    // letter is the caller's own text.
    if (!manualLetterContent) {
      const identityResult = await tryLoadLetterConsumerIdentity(clientId);
      if (!identityResult.ok) {
        return NextResponse.json(letterIdentityIncompleteBody(identityResult.error), { status: 409 });
      }
      consumer = identityResult.identity;
    }

    // Generate dispute letter using AI generator with FCRA/CRSA/Metro2 compliance (unless caller provided content)
    // The library only steers an AI prompt, so a template letter records none.
    const generationSelection = letterContent || templateOnly
      ? { chosen: null, score: 0, rationale: [], runnersUp: [] }
      : await selectLibraryForGeneration({
        round: round ?? 1,
        targetRecipient: resolvedRecipient,
        bureau,
        itemType: negativeItem?.itemType || 'unknown',
        reasonCodes: letterReasonCodes,
        methodology: methodology || undefined,
      });

    // A furnisher or collector letter goes to its own creditor: the item's name (or an explicit recipient name) picks the
    // address, and a request address naming another creditor is not used.
    let recipientAddress: RecipientAddress | undefined;
    if (recipientNeedsAddress(resolvedRecipient)) {
      const itemCreditor = negativeItem?.creditorName || typedItemData?.creditorName || '';
      if (recipientNameMismatch(body.recipientName, itemCreditor)) {
        return NextResponse.json(RECIPIENT_NAME_MISMATCH_BODY, { status: 400 });
      }
      const resolved = await resolveRecipientAddress({
        name: itemCreditor,
        entityType: resolvedRecipient === 'collector' ? 'collector' : 'furnisher',
        inline: inlineRecipientAddress,
      });
      if (!resolved) return NextResponse.json(recipientAddressRequired(itemCreditor), { status: 400 });
      recipientAddress = resolved;
    }

    // The account number the letter states is the Effective Value of the linked credit account (staff corrections
    // applied); an item without a linked account states none.
    const effectiveAccountNumber = canonicalItemKind === 'tradeline' ? await loadEffectiveAccountNumber(negativeItemId) : null;

    // A supplied letter is checked as an edit to a saved one is, before anything is stored.
    const supplied = manualLetterContent
      ? checkSuppliedLetter(manualLetterContent, {
        reasonCodes: letterReasonCodes,
        creditorName: negativeItem?.creditorName || typedItemData?.creditorName,
        originalCreditor: negativeItem?.originalCreditor,
        accountNumber: effectiveAccountNumber,
        bureau,
        escalationPath: resolvedRecipient,
        methodology,
        disputeType,
      }, acknowledgeWarnings === true)
      : null;
    if (supplied?.kind === 'blocked') return NextResponse.json({ error: 'Letter blocked', findings: supplied.findings }, { status: 422 });
    if (supplied?.kind === 'warnings') return NextResponse.json({ error: 'needs_acknowledgement', findings: supplied.findings }, { status: 409 });

    // A bureau letter is written from the recorded history of the item; a refusal is raised before anything is generated.
    const letterItem = {
      kind: canonicalItemKind,
      creditorName: negativeItem?.creditorName || typedItemData?.creditorName || 'Unknown Creditor',
      itemType: negativeItem?.itemType || typedItemData?.itemType || 'unknown',
    };
    const prepared = consumer && resolvedRecipient === 'bureau'
      ? await prepareBureauLetter({
        clientId,
        bureau,
        items: [{ id: canonicalItemId, kind: canonicalItemKind, label: bureauItemLabel(letterItem), name: letterItem.creditorName, itemType: letterItem.itemType }],
        findingsByItem: findings?.findingsByItem,
        requestedDisputeType: disputeType,
        round: round ?? 1,
        reasonCodes: normalizedReasonCodes,
        now: new Date(),
      })
      : null;
    // A CFPB complaint states the recorded history; it is never refused for it.
    const cfpbFacts = consumer && resolvedRecipient === 'cfpb'
      ? (await loadBureauLetterFacts({
        clientId,
        bureau,
        items: [{ id: canonicalItemId, kind: canonicalItemKind, label: bureauItemLabel(letterItem) }],
        reasonCodes: normalizedReasonCodes,
        now: new Date(),
      })).facts[canonicalItemId]
      : undefined;

    // New evidence the letter states is enclosed with it and tied to the dispute.
    for (const documentId of prepared?.documentIds ?? []) {
      if (!enclosureIds.includes(documentId)) enclosureIds.push(documentId);
    }
    const enclosures = !consumer || enclosureIds.length === 0
      ? []
      : (await loadEvidenceDocuments({ id: clientId }, enclosureIds)).map(doc => ({
        documentType: doc.fileType || 'other',
        documentName: DOCUMENT_TYPE_LABELS[doc.fileType as keyof typeof DOCUMENT_TYPE_LABELS] || doc.fileName,
      }));

    const generation = !consumer ? null : await generateUniqueDisputeLetter({
      disputeType: disputeType || 'standard',
      round: round ?? 1,
      targetRecipient: resolvedRecipient,
      clientData: consumer,
      itemData: {
        creditorName: negativeItem?.creditorName || typedItemData?.creditorName || 'Unknown Creditor',
        originalCreditor: negativeItem?.originalCreditor || undefined,
        accountNumber: effectiveAccountNumber || undefined,
        itemType: negativeItem?.itemType || typedItemData?.itemType || 'unknown',
        amount: negativeItem?.amount ?? typedItemData?.amount ?? undefined,
        dateReported: negativeItem?.dateReported?.toISOString() || typedItemData?.dateReported?.toISOString() || undefined,
        disputedValue: typedItemData?.disputedValue || undefined,
        bureau,
        kind: canonicalItemKind,
        bureauFacts: prepared?.facts[canonicalItemId] ?? cfpbFacts,
      },
      reasonCodes: letterReasonCodes,
      customReason: disputeReason,
      metro2Violations: findings?.metro2Violations,
      enclosures,
      librarySelection: generationSelection,
      templateOnly,
      methodology: methodology || undefined,
      recipientAddress,
    });
    const generatedLetterContent = manualLetterContent ?? generation?.letter ?? '';

    const normalizedConfidence = analysisConfidence !== undefined && analysisConfidence !== null
      ? Math.round(analysisConfidence)
      : null;

    // Persist the dispute and its first revision through the shared generation seam.
    const now = new Date();
    
    // Build escalation history with admin info for audit trail
    const initialHistory = JSON.stringify([{
      action: 'created',
      timestamp: now.toISOString(),
      adminId: adminUser.id,
      adminEmail: adminUser.email,
    }]);

    // The item's effective creditor name, as the letter states it.
    const creditorNameValue = negativeItem?.creditorName || typedItemData?.creditorName || null;

    let persistedDraft: Awaited<ReturnType<typeof createDisputeDraft>>;
    try {
      persistedDraft = await createDisputeDraft({
        clientId,
        // Named, or the client's sole active credit restoration engagement: persisted on the dispute either way.
        serviceEngagementId: typeof serviceEngagementId === 'string' && serviceEngagementId ? serviceEngagementId : null,
        negativeItemId,
        itemKind: canonicalItemKind,
        itemId: canonicalItemId,
        bureau,
        disputeReason,
        disputeType: disputeType || 'standard',
        round: round ?? 1,
        reasonCodes: letterReasonCodes,
        citedFindings: findings?.metro2Violations,
        ...(enclosureIds.length > 0 ? { enclosureIds } : {}),
        policyDecision,
        escalationPath: resolvedRecipient,
        methodology,
        letterContent: generatedLetterContent,
        generatedByAi: generation?.source === 'ai',
        status: status || 'draft',
        revisionSource: letterContent ? 'manual' : 'generated',
        lintFindings: supplied?.findings,
        warningsAcknowledged: supplied?.warningsAcknowledged,
        creditorName: creditorNameValue,
        accountNumber: effectiveAccountNumber,
        dunningNoticeDate: parseDunningNoticeDate(dunningNoticeDate),
        items: [{
          id: canonicalItemId,
          kind: canonicalItemKind,
          bureau,
          bureauTemplate: prepared?.templates[canonicalItemId],
          creditorName: negativeItem?.creditorName || typedItemData?.creditorName || null,
          originalCreditor: negativeItem?.originalCreditor || null,
          accountNumber: effectiveAccountNumber || null,
          itemType: negativeItem?.itemType || typedItemData?.itemType || 'unknown',
          amount: negativeItem?.amount ?? typedItemData?.amount ?? null,
          dateReported: negativeItem?.dateReported?.toISOString() || typedItemData?.dateReported?.toISOString() || null,
        }],
        actorUserId: adminUser.id,
        priorDisputeId,
        analysisConfidence: normalizedConfidence,
        autoSelected: !!autoSelected,
        evidencePacketIds: [...new Set([...evidencePacketIds, ...(prepared?.evidencePacketIds ?? [])])],
      });
    } catch (error) {
      const refusal = disputeRefusalResponse(error);
      if (refusal) return refusal;
      throw error;
    }
    const id = persistedDraft.disputeId;

    await db.update(disputes).set({
      fcraSections: fcraSections ? JSON.stringify(fcraSections) : null,
      // Free text about the client's report: encrypted like the rest of the dispute's fields.
      ...(disputedFields ? { disputedFields: String(encryptDisputeData({ disputedFields: JSON.stringify(disputedFields) }).disputedFields) } : {}),
      escalationHistory: initialHistory,
      trackingNumber: trackingNumber || null,
      responseChannel: responseChannel || null,
      scoreImpact: scoreImpact ?? null,
      updatedAt: now,
    }).where(eq(disputes.id, id));
    
    logServerEvent({ level: 'info', event: 'server.app.api.admin.disputes.log', error: `[AUDIT] Dispute ${id} created by admin ${adminUser.email} for client ${clientId}` });

    // Fetch the created dispute
    const [createdDispute] = await db
      .select()
      .from(disputes)
      .where(eq(disputes.id, id))
      .limit(1);

    return NextResponse.json({
      id: createdDispute.id,
      client_id: createdDispute.clientId,
      negative_item_id: createdDispute.negativeItemId,
      item_kind: createdDispute.itemKind,
      item_id: createdDispute.itemId,
      bureau: createdDispute.bureau,
      dispute_reason: createdDispute.disputeReason,
      dispute_type: createdDispute.disputeType,
      status: createdDispute.status,
      round: createdDispute.round,
      letter_content: readableLetterContent(createdDispute.letterContent),
      tracking_number: createdDispute.trackingNumber,
      sent_at: createdDispute.sentAt?.toISOString(),
      response_deadline: createdDispute.responseDeadline?.toISOString(),
      reason_codes: createdDispute.reasonCodes,
      policy_decision: createdDispute.policyDecision ? JSON.parse(createdDispute.policyDecision) : null,
      generation_source: generation ? generation.source : 'manual',
      generation_failure_reason: generation?.failureReason ?? null,
      // This form asks for AI; say when the template wrote the letter instead.
      warnings: [...(prepared?.warnings ?? []), ...((prepared?.followUp || cfpbFacts) && !templateOnly && !manualLetterContent ? [TEMPLATE_USED_NOTICE] : [])],
      analysis_confidence: createdDispute.analysisConfidence,
      auto_selected: createdDispute.autoSelected,
      created_at: createdDispute.createdAt?.toISOString(),
    }, { status: 201 });
  } catch (error) {
    if (error instanceof AccountNumberUnreadableError) {
      return NextResponse.json(ACCOUNT_NUMBER_UNREADABLE_BODY, { status: 422 });
    }
    if (error instanceof BureauTemplateRefusedError) {
      return NextResponse.json({ error: error.message, code: error.code, missing_fact: error.missingFact }, { status: 422 });
    }
    if (isLetterLintBlockedError(error)) {
      return NextResponse.json(lintRefusalBody(error), { status: 422 });
    }
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.error', error: error });
    return NextResponse.json(
      { error: 'Failed to create dispute' },
      { status: 500 }
    );
  }
}

function isLetterLintBlockedError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'LETTER_LINT_BLOCKED';
}

async function getHandler(request: NextRequest) {
  const adminUser = await validateAdmin('disputes:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  const { searchParams } = new URL(request.url);
  const clientId = searchParams.get('client_id');
  const status = searchParams.get('status');
  const bureau = searchParams.get('bureau');
  const round = searchParams.get('round');
  const outcome = searchParams.get('outcome');
   const methodology = searchParams.get('methodology');
  const awaitingResponse = searchParams.get('awaiting_response');
  const overdue = searchParams.get('overdue');

  try {
    // Build query with optional filters
    let query = db
      .select({
        dispute: disputes,
        client: clients,
      })
      .from(disputes)
      .leftJoin(clients, eq(disputes.clientId, clients.id));

    const conditions = [];

    if (clientId) {
      conditions.push(eq(disputes.clientId, clientId));
    }

    if (status) {
      conditions.push(eq(disputes.status, status));
    }

    if (bureau) {
      conditions.push(eq(disputes.bureau, bureau));
    }

    if (round) {
      conditions.push(eq(disputes.round, parseInt(round)));
    }

    if (outcome) {
      conditions.push(eq(disputes.outcome, outcome));
    }

    if (methodology) {
      conditions.push(eq(disputes.methodology, methodology));
    }

    // Filter for disputes awaiting response (sent but no response yet)
    if (awaitingResponse === 'true') {
      conditions.push(eq(disputes.status, 'sent'));
    }

    // Apply conditions if any
    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    let results: Array<{
      dispute: {
        id: string;
        clientId: string;
        negativeItemId: string | null;
        bureau: string;
        disputeReason: string;
        disputeType: string | null;
        status: string | null;
        round: number | null;
        letterContent: string | null;
        trackingNumber: string | null;
        sentAt: Date | null;
        responseDeadline: Date | null;
        responseReceivedAt: Date | null;
        outcome: string | null;
        responseNotes: string | null;
        creditorName: string | null;
        accountNumber: string | null;
        createdAt: Date | null;
        updatedAt: Date | null;
        responseDocumentUrl?: string | null;
        responseChannel?: string | null;
        scoreImpact?: number | null;
        reasonCodes?: string | null;
        analysisConfidence?: number | null;
        autoSelected?: boolean | null;
      };
      client: {
        firstName: string;
        lastName: string;
      } | null;
    }>;

    try {
      results = await query;
    } catch (queryError) {
      if (!isMissingColumnError(queryError)) {
        throw queryError;
      }

      // Backward compatibility for environments missing recent disputes columns.
      let fallbackQuery = db
        .select({
          dispute: {
            id: disputes.id,
            clientId: disputes.clientId,
            negativeItemId: disputes.negativeItemId,
            bureau: disputes.bureau,
            disputeReason: disputes.disputeReason,
            disputeType: disputes.disputeType,
            status: disputes.status,
            round: disputes.round,
            escalationPath: disputes.escalationPath,
            letterContent: disputes.letterContent,
            trackingNumber: disputes.trackingNumber,
            sentAt: disputes.sentAt,
            responseDeadline: disputes.responseDeadline,
            responseReceivedAt: disputes.responseReceivedAt,
            outcome: disputes.outcome,
            responseNotes: disputes.responseNotes,
            creditorName: disputes.creditorName,
            accountNumber: disputes.accountNumber,
            createdAt: disputes.createdAt,
            updatedAt: disputes.updatedAt,
          },
          client: {
            firstName: clients.firstName,
            lastName: clients.lastName,
          },
        })
        .from(disputes)
        .leftJoin(clients, eq(disputes.clientId, clients.id));

      const fallbackConditions = [];
      if (clientId) fallbackConditions.push(eq(disputes.clientId, clientId));
      if (status) fallbackConditions.push(eq(disputes.status, status));
      if (bureau) fallbackConditions.push(eq(disputes.bureau, bureau));
      if (round) fallbackConditions.push(eq(disputes.round, parseInt(round)));
      if (outcome) fallbackConditions.push(eq(disputes.outcome, outcome));
      if (awaitingResponse === 'true') fallbackConditions.push(eq(disputes.status, 'sent'));

      if (fallbackConditions.length > 0) {
        fallbackQuery = fallbackQuery.where(and(...fallbackConditions)) as typeof fallbackQuery;
      }

      results = await fallbackQuery;
    }

    // Filter overdue in JS (deadline passed, no response)
    let filteredResults = results;
    if (overdue === 'true') {
      const now = new Date();
      filteredResults = results.filter(r => {
        const deadline = r.dispute.responseDeadline;
        return deadline && deadline < now && !r.dispute.responseReceivedAt;
      });
    }

    // Sort by response deadline (urgent first), then by created date
    filteredResults.sort((a, b) => {
      // Prioritize items with deadlines
      if (a.dispute.responseDeadline && !b.dispute.responseDeadline) return -1;
      if (!a.dispute.responseDeadline && b.dispute.responseDeadline) return 1;
      
      // Sort by deadline if both have one
      if (a.dispute.responseDeadline && b.dispute.responseDeadline) {
        return a.dispute.responseDeadline.getTime() - b.dispute.responseDeadline.getTime();
      }
      
      // Fall back to created date
      return (b.dispute.createdAt?.getTime() || 0) - (a.dispute.createdAt?.getTime() || 0);
    });

    return NextResponse.json({
      disputes: filteredResults.map(({ dispute: rawDispute, client: c }) => {
        const d = rawDispute as typeof disputes.$inferSelect;
        return {
          id: d.id,
          client_id: d.clientId,
          client_name: safeDecryptClientName(c),
          negative_item_id: d.negativeItemId,
          item_kind: d.itemKind,
          item_id: d.itemId,
          bureau: d.bureau,
          // Who the letter is addressed to, so Mark as Sent records the actual recipient.
          target_recipient: d.escalationPath ?? null,
          company_letter: isCompanyDispute(d),
          dispute_reason: d.disputeReason,
          dispute_type: d.disputeType,
          status: d.status,
          round: d.round,
          letter_content: readableOptionalLetterContent(d.letterContent),
          tracking_number: d.trackingNumber,
          sent_at: d.sentAt?.toISOString(),
          response_deadline: d.responseDeadline?.toISOString(),
          response_received_at: d.responseReceivedAt?.toISOString(),
          outcome: d.outcome,
          response_notes: readableOptionalTextOrNotice(d.responseNotes),
          response_document_url: d.responseDocumentUrl || null,
          response_channel: d.responseChannel || null,
          score_impact: d.scoreImpact ?? null,
          reason_codes: d.reasonCodes || null,
          analysis_confidence: d.analysisConfidence ?? null,
          auto_selected: d.autoSelected ?? null,
          creditor_name: readableCreditorName(d.creditorName),
          account_number: readableOptionalTextOrNotice(d.accountNumber, UNREADABLE_ACCOUNT_NUMBER_TEXT),
          created_at: d.createdAt?.toISOString(),
          updated_at: d.updatedAt?.toISOString(),
        };
      }),
      total: filteredResults.length,
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.error', error: error });
    return NextResponse.json(
      { error: 'Failed to fetch disputes' },
      { status: 500 }
    );
  }
}

// Export rate-limited handlers
export const POST = rateLimited(sensitiveLimiter)(postHandler);
export const GET = rateLimited(sensitiveLimiter)(getHandler);
