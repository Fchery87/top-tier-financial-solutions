import { isBureauDispute, isCompanyDispute } from '@/lib/dispute-policy-decision';
import { NextRequest, NextResponse } from 'next/server';
import { assertSubmissionAllowed, disputeRefusalResponse, submitDispute, type SubmissionPreflight } from '@/lib/disputes/create-and-submit';
import { assertDraftHistoryAnswersCurrent } from '@/lib/disputes/draft-history-freshness';
import { lockClientDisputeHistory } from '@/lib/disputes/history-lock';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { db } from '@/db/client';
import { clients, disputes, negativeItems, disputeOutcomes } from '@/db/schema';
import { loadEvidenceDocuments } from '@/lib/client-documents/evidence';
import { and, eq, isNull, notInArray, or } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import {
  decryptNegativeItemData,
  DECRYPTION_FAILED,
  encryptCreditorName,
  encryptUserText,
  readableCreditorName,
  readableLetterContent,
  readableOptionalTextOrNotice, UNREADABLE_ACCOUNT_NUMBER_TEXT, UNREADABLE_REASON_TEXT,
  UnreadableEncryptedInputError,
} from '@/lib/db-encryption';
import { isRefusedUserText, PLAIN_TEXT_INPUT_ERROR } from '@/lib/request-validation';
import { isAnnualDisclosureDispute, lockAnnualDisclosureForSend } from '@/lib/disputes/annual-disclosure';
import { recordLibraryOutcome } from '@/lib/letter-library-effectiveness';
import { saveDisputeLetter } from '@/lib/dispute-letter-workflow';
import { triggerAutomation } from '@/lib/email-service';
import { calculateDisputeDeadlines } from '@/lib/dispute-automation';
import {
  getResponseReviewRecommendation,
  type ResponseReviewOutcome,
} from '@/lib/response-review-recommendation';
import { citedInChain, loadNewFacts } from '@/lib/new-facts';
import { loadDisputeChain } from '@/lib/dispute-escalation-decision';
import { isControlledEvidenceDocumentKey } from '@/lib/evidence-documents';
import { findAwaitingClientConfirmation } from '@/lib/dispute-evidence';
import { logServerEvent } from '@/lib/server-logger';
import { recordAdminActivity } from '@/lib/admin-activity';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { formatLetterDate } from '@/lib/letter-rendering/letter-dates';
import { decryptClientName } from '@/lib/client-display-identity';
import { moveCycleToSentIfComplete } from '@/lib/next-round-store';
import { clientArchivedResponse } from '@/lib/client-workspace/client-active';

const STRUCTURED_RESPONSE_OUTCOMES: ReadonlySet<string> = new Set([
  'deleted',
  'updated',
  'verified',
  'no_response',
  'frivolous',
]);

/**
 * A cycle dispute was sent or deleted: the cycle moves ready -> sent once every remaining letter
 * is sent (audited in the store's transaction). A failure leaves the dispute change in place; the
 * next change retries the idempotent move.
 */
async function moveCycleAfterSentChange(cycleId: string | null, actorUserId: string): Promise<void> {
  if (!cycleId) return;
  try {
    await moveCycleToSentIfComplete({ cycleId, actorUserId, now: new Date() });
  } catch {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.id.cycle_sent.error', resourceType: 'dispute_cycle', resourceId: cycleId });
  }
}

/** Statuses PUT accepts. `submitted` is a synonym of `sent` and is stored as `sent`. */
const ALLOWED_PUT_STATUSES: ReadonlySet<string> = new Set(['draft', 'ready', 'sent', 'submitted', 'in_progress', 'responded', 'resolved', 'escalated']);
/** What a dispute becomes once a letter has gone out. Only sending (`sent`) may enter this family from an unsent dispute. */
const POST_SEND_STATUSES: ReadonlySet<string> = new Set(['in_progress', 'responded', 'resolved', 'escalated']);

const DEADLINE_OPEN_ERROR = 'No response can be recorded only after the response deadline has elapsed';

const ALREADY_RESPONDED_ERROR = 'No response cannot be recorded on a dispute that already has a response';

/** A response was received, or an outcome other than no_response recorded: no_response would overwrite it. */
function hasRecordedResponse(dispute: { outcome: string | null; responseReceivedAt: Date | null }): boolean {
  return Boolean(dispute.responseReceivedAt) || Boolean(dispute.outcome && dispute.outcome !== 'no_response');
}

/** The locked row no longer allows no_response, though the check before the lock did. */
class NoResponseRefusedError extends Error {}

/** The dispute was sent between the read and the lock, and this request writes what only an unsent one allows. */
class DisputeChangedError extends Error {}

function isResponseReviewOutcome(value: unknown): value is ResponseReviewOutcome {
  return typeof value === 'string' && STRUCTURED_RESPONSE_OUTCOMES.has(value);
}

// GET single dispute
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('disputes:read');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;

  try {
    const [dispute] = await db
      .select()
      .from(disputes)
      .where(eq(disputes.id, id))
      .limit(1);

    if (!dispute) {
      return NextResponse.json({ error: 'Dispute not found' }, { status: 404 });
    }

    // The letter is the client's dispute prose (PII and credit data): audit the read before returning it. A failed
    // audit write fails the request (caught below as a 500), so a letter is never served unaudited.
    if (dispute.letterContent) {
      await recordSensitiveRead(db, {
        kind: 'dispute_letter',
        actorUserId: adminUser.id,
        disputeId: dispute.id,
        route: request.nextUrl.pathname,
        requestId: request.headers.get('x-request-id') ?? 'unavailable',
      });
    }

    // Get client info
    const [client] = await db
      .select()
      .from(clients)
      .where(eq(clients.id, dispute.clientId))
      .limit(1);

    // Get negative item info if exists
    let negativeItem = null;
    if (dispute.negativeItemId) {
      const [item] = await db
        .select()
        .from(negativeItems)
        .where(eq(negativeItems.id, dispute.negativeItemId))
        .limit(1);
      negativeItem = item;
    }

    // creditorName is an encrypted column: decrypt both copies before they leave the server.
    const disputeCreditorName = readableCreditorName(dispute.creditorName);
    const negativeItemCreditorName = negativeItem
      ? (decryptNegativeItemData({ creditorName: negativeItem.creditorName }).creditorName as string | null)
      : null;

    // An unreadable letter is reported as unavailable; the rest of the dispute still loads.
    let letterContent: string | null = null;
    let letterUnreadable = false;
    try {
      letterContent = readableLetterContent(dispute.letterContent);
    } catch (error) {
      letterUnreadable = true;
      logServerEvent({ level: 'error', event: 'dispute-letter.current.unreadable', resourceType: 'dispute_letter', resourceId: dispute.id, actorUserId: adminUser.id, error });
    }

    return NextResponse.json({
      dispute: {
        id: dispute.id,
        client_id: dispute.clientId,
        client_name: client ? decryptClientName(client.firstName, client.lastName).fullName || 'Unknown' : 'Unknown',
        negative_item_id: dispute.negativeItemId,
        item_kind: dispute.itemKind ?? (dispute.negativeItemId ? 'tradeline' : null),
        item_id: dispute.itemId ?? dispute.negativeItemId,
        bureau: dispute.bureau,
        dispute_reason: dispute.disputeReason,
        dispute_type: dispute.disputeType,
        target_recipient: dispute.escalationPath || (() => {
          try { return JSON.parse(dispute.policyDecision || '{}').targetRecipient || null; } catch { return null; }
        })(),
        status: dispute.status,
        round: dispute.round,
        letter_content: letterContent,
        letter_content_unreadable: letterUnreadable,
        tracking_number: dispute.trackingNumber,
        sent_at: dispute.sentAt?.toISOString(),
        response_deadline: dispute.responseDeadline?.toISOString(),
        response_received_at: dispute.responseReceivedAt?.toISOString(),
        outcome: dispute.outcome,
        response_notes: readableOptionalTextOrNotice(dispute.responseNotes),
        response_document_id: dispute.responseDocumentId,
        response_document_url: dispute.responseDocumentUrl,
        response_channel: dispute.responseChannel,
        score_impact: dispute.scoreImpact,
        reason_codes: dispute.reasonCodes,
        analysis_confidence: dispute.analysisConfidence,
        auto_selected: dispute.autoSelected,
        escalation_reason: readableOptionalTextOrNotice(dispute.escalationReason, UNREADABLE_REASON_TEXT),
         creditor_name: disputeCreditorName !== DECRYPTION_FAILED ? (disputeCreditorName || negativeItemCreditorName) : negativeItemCreditorName,
        account_number: readableOptionalTextOrNotice(dispute.accountNumber, UNREADABLE_ACCOUNT_NUMBER_TEXT),
        created_at: dispute.createdAt?.toISOString(),
        updated_at: dispute.updatedAt?.toISOString(),
      },
      negative_item: negativeItem ? {
        id: negativeItem.id,
        item_type: negativeItem.itemType,
        creditor_name: negativeItemCreditorName,
        original_creditor: readableCreditorName(negativeItem.originalCreditor),
        amount: negativeItem.amount,
        bureau: negativeItem.bureau,
        risk_severity: negativeItem.riskSeverity,
      } : null,
    });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.id.error', error: error });
    return NextResponse.json({ error: 'Failed to fetch dispute' }, { status: 500 });
  }
}

// UPDATE dispute (status, response logging, outcome)
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;

  try {
    const body = await request.json();
    const {
      status,
      outcome,
      responseNotes,
      responseDocumentId,
      responseDocumentUrl,
      responseChannel,
      submissionMethod,
      submissionRecipient,
      submissionProofDocumentUrl,
      submissionDate,
      trackingNumber,
      sentAt,
      responseReceivedAt,
      escalationReason,
      createNextRound,
      scoreImpact,
      reasonCodes,
      analysisConfidence,
      autoSelected,
      responseType,
      letterContent,
      acknowledgeWarnings,
      expectedRevision,
    } = body;

    if ([responseNotes, escalationReason, letterContent].some(isRefusedUserText)) {
      return NextResponse.json({ error: PLAIN_TEXT_INPUT_ERROR }, { status: 400 });
    }

    // Get current dispute
    const [currentDispute] = await db
      .select()
      .from(disputes)
      .where(eq(disputes.id, id))
      .limit(1);

    if (!currentDispute) {
      return NextResponse.json({ error: 'Dispute not found' }, { status: 404 });
    }

    if (createNextRound === true) {
      return NextResponse.json({
        error: 'Response review cannot create a next-cycle draft automatically',
      }, { status: 400 });
    }

    // Archived-client policy: no manual letter save and no mark-sent for an archived client. Recording a response
    // outcome stays allowed, so only these two writes are refused.
    const isMarkingSubmitted = status === 'sent' || status === 'submitted' || sentAt !== undefined;
    if (letterContent !== undefined || isMarkingSubmitted) {
      const archived = await clientArchivedResponse(currentDispute.clientId);
      if (archived) return archived;
    }

    if (currentDispute.sentAt && reasonCodes !== undefined) {
      return NextResponse.json({ error: 'Reason codes are immutable after a dispute is sent' }, { status: 409 });
    }

    let negativeItem: typeof negativeItems.$inferSelect | null = null;
    if (currentDispute.negativeItemId) {
      const [item] = await db
        .select()
        .from(negativeItems)
        .where(eq(negativeItems.id, currentDispute.negativeItemId))
        .limit(1);
      negativeItem = item || null;
    }

    if (status !== undefined && (typeof status !== 'string' || !ALLOWED_PUT_STATUSES.has(status))) {
      return NextResponse.json({ error: 'Unsupported dispute status' }, { status: 400 });
    }

    // An unsent dispute (no sentAt and still a draft or ready letter) can only become sent by being sent: through the submission gate with
    // Submission Tracking. The later statuses (in_progress, responded, resolved, escalated) record what happened after a
    // letter went out, so they are refused until it has. This keeps a draft from entering billing as "disputed".
    const isUnsent = !currentDispute.sentAt && (!currentDispute.status || currentDispute.status === 'draft' || currentDispute.status === 'ready');
    if (isUnsent && typeof status === 'string' && POST_SEND_STATUSES.has(status)) {
      return NextResponse.json({
        error: 'This dispute has not been sent. Send it with submission tracking before recording a later status.',
        code: 'DISPUTE_NOT_SENT',
      }, { status: 409 });
    }

    const markingSent = status === 'sent' || status === 'submitted' || (sentAt !== undefined && sentAt !== null);
    // Only the unsent -> sent transition goes through the gate; later edits to a sent dispute keep an ownership check.
    const sendingNow = markingSent && isUnsent;
    if (markingSent) {
      const awaitingConfirmation = await findAwaitingClientConfirmation(id);
      if (awaitingConfirmation) {
        return NextResponse.json({ error: 'High-risk evidence packet is awaiting client confirmation' }, { status: 409 });
      }
    }
    // The tracking date stands in for sentAt when a dispute is marked sent without one, so the first-package event and
    // the response deadlines have a real date.
    const effectiveSentAt = sendingNow
      ? (sentAt instanceof Date || typeof sentAt === 'string' ? sentAt : submissionDate)
      : sentAt;

    // Every deadline of a sent dispute counts from its send date, so the date can be corrected but never removed.
    if (currentDispute.sentAt && sentAt !== undefined && !sentAt) {
      return NextResponse.json({ error: 'The send date of a sent dispute cannot be cleared' }, { status: 409 });
    }
    // The portal and the round counts would read a mailed letter as unsent.
    if (currentDispute.sentAt && status !== currentDispute.status && (status === 'draft' || status === 'ready')) {
      return NextResponse.json({ error: 'A sent dispute cannot go back to draft or ready' }, { status: 409 });
    }

    const hasSubmissionTracking = Boolean(submissionMethod && submissionRecipient && (submissionDate || sentAt));
    if (isMarkingSubmitted && !hasSubmissionTracking) {
      return NextResponse.json({ error: 'Submission tracking is required before marking a dispute submitted' }, { status: 400 });
    }

    if (letterContent !== undefined && typeof letterContent !== 'string') {
      return NextResponse.json({ error: 'letterContent must be a string' }, { status: 400 });
    }

    // Refuse a send before anything is saved: engagement, Compliance Gate and Cancellation Window are evaluated first, so
    // a refused send leaves no letter revision behind.
    let preflight: SubmissionPreflight | undefined;
    if (sendingNow) preflight = await assertSubmissionAllowed(currentDispute);
    const markingReady = !markingSent && isUnsent && status === 'ready';
    if (markingReady && letterContent !== undefined) {
      await assertDraftHistoryAnswersCurrent(db, [currentDispute]);
    }

    if (letterContent !== undefined && !sendingNow) {
      const letterResult = await saveDisputeLetter({
        disputeId: id,
        content: letterContent,
        source: 'manual',
        actorUserId: adminUser.id,
        acknowledgeWarnings: acknowledgeWarnings === true,
        expectedRevision: typeof expectedRevision === 'number' ? expectedRevision : undefined,
      });
      if (letterResult.kind === 'immutable') return NextResponse.json({ error: 'This letter is immutable' }, { status: 409 });
      if (letterResult.kind === 'conflict') return NextResponse.json({ error: 'conflict', ...letterResult }, { status: 409 });
      if (letterResult.kind === 'blocked') return NextResponse.json({ error: 'This letter references data that is not in the client file.', ...letterResult }, { status: 422 });
      if (letterResult.kind === 'warnings') return NextResponse.json({ error: 'needs_acknowledgement', ...letterResult }, { status: 409 });
    }

    if (outcome !== undefined && !isResponseReviewOutcome(outcome)) {
      return NextResponse.json({ error: 'Outcome must use structured response review vocabulary' }, { status: 400 });
    }

    if (responseReceivedAt !== undefined && outcome === undefined) {
      return NextResponse.json({ error: 'Response Review requires a response document and outcome classification' }, { status: 400 });
    }

    let selectedResponseDocument: { id: string; fileUrl: string } | null = null;
    let annualNoResponse = false;

    if (outcome !== undefined) {
      if (outcome === 'no_response') {
        if (hasRecordedResponse(currentDispute)) {
          return NextResponse.json({ error: ALREADY_RESPONDED_ERROR }, { status: 400 });
        }
        let deadline = currentDispute.responseDeadline;
        if (currentDispute.sentAt && await isAnnualDisclosureDispute(db, currentDispute)) {
          annualNoResponse = true;
          const recalculated = calculateDisputeDeadlines(currentDispute.sentAt, currentDispute.escalationPath, true);
          if (!deadline || deadline < recalculated.responseDeadline) deadline = recalculated.responseDeadline;
        }
        if (!deadline || deadline > new Date()) {
          return NextResponse.json({ error: DEADLINE_OPEN_ERROR }, { status: 400 });
        }
        if (responseReceivedAt || responseDocumentId || responseDocumentUrl) {
          return NextResponse.json({
            error: 'No response reviews cannot include response evidence or a receipt date',
          }, { status: 400 });
        }
      } else {
        const requestedResponseDocumentId = typeof responseDocumentId === 'string'
          ? responseDocumentId.trim()
          : '';
        if (!responseReceivedAt) {
          return NextResponse.json({
            error: 'Response Review requires a response date and response document for this outcome',
          }, { status: 400 });
        }
        if (!requestedResponseDocumentId) {
          return NextResponse.json({
            error: 'Response Review requires a controlled response document for this outcome',
          }, { status: 400 });
        }

        // A client document owned by the client and not rejected.
        const [document] = await loadEvidenceDocuments({ id: currentDispute.clientId }, [requestedResponseDocumentId]);

        if (!document || !isControlledEvidenceDocumentKey(document.fileUrl)) {
          return NextResponse.json({
            error: 'Response document must belong to the dispute client',
          }, { status: 400 });
        }

        selectedResponseDocument = document;
      }
    }

    // Build update object
    const updateData: Record<string, unknown> = {
      updatedAt: new Date(),
    };
    if (status !== undefined) {
      updateData.status = status === 'submitted' ? 'sent' : status;
    } else if (sendingNow) {
      updateData.status = 'sent';
    }

    if (outcome !== undefined) {
      updateData.outcome = outcome;
    }

    if (responseNotes !== undefined) {
      updateData.responseNotes = encryptUserText(responseNotes);
    }

    if (selectedResponseDocument) {
      updateData.responseDocumentId = selectedResponseDocument.id;
      updateData.responseDocumentUrl = selectedResponseDocument.fileUrl;
    }

    if (responseChannel !== undefined) {
      updateData.responseChannel = responseChannel;
    }

    if (submissionMethod !== undefined) {
      updateData.submissionMethod = submissionMethod;
      if (submissionMethod === 'certified_mail' && responseChannel === undefined) {
        updateData.responseChannel = 'mail';
      }
    }

    if (submissionRecipient !== undefined) {
      updateData.submissionRecipient = submissionRecipient;
    }

    if (submissionProofDocumentUrl !== undefined) {
      updateData.submissionProofDocumentUrl = submissionProofDocumentUrl;
    }

    if (scoreImpact !== undefined) {
      updateData.scoreImpact = scoreImpact;
    }

    if (reasonCodes !== undefined) {
      updateData.reasonCodes = Array.isArray(reasonCodes) ? JSON.stringify(reasonCodes) : reasonCodes;
    }

    if (analysisConfidence !== undefined) {
      updateData.analysisConfidence = Math.round(analysisConfidence);
    }

    if (autoSelected !== undefined) {
      updateData.autoSelected = !!autoSelected;
    }

    if (trackingNumber !== undefined) {
      updateData.trackingNumber = trackingNumber;
    }

    if (effectiveSentAt !== undefined) {
      updateData.sentAt = effectiveSentAt ? new Date(effectiveSentAt) : null;
    }

    if (responseReceivedAt !== undefined) {
      updateData.responseReceivedAt = responseReceivedAt ? new Date(responseReceivedAt) : null;
    }

    if (escalationReason !== undefined) {
      updateData.escalationReason = encryptUserText(escalationReason);
    }

    // Admin audit entry for the escalation history, appended to the history as it is once the row is locked.
    const historyEntry = {
      action: status !== undefined ? `status_changed_to_${status}` : 'updated',
      timestamp: new Date().toISOString(),
      adminId: adminUser.id,
      adminEmail: adminUser.email,
      changes: {
        ...(status !== undefined && { status }),
        ...(outcome !== undefined && { outcome }),
        ...(selectedResponseDocument && { responseDocumentId: selectedResponseDocument.id }),
        ...(sentAt !== undefined && { sentAt }),
        ...(responseChannel !== undefined && { responseChannel }),
        ...(scoreImpact !== undefined && { scoreImpact }),
      },
    };

    // Decided inside the write transaction from the dispute row as it is once locked: a concurrent request that got
    // there first has committed by then, so only one outcome row and one email of each kind come from the two.
    let previous: Pick<typeof currentDispute, 'outcome' | 'responseReceivedAt' | 'sentAt' | 'responseDeadline'> = currentDispute;
    let outcomeRecorded = false;
    // A send dates the dispute inside its transaction, from the report flag read under a lock. The report is locked
    // before the engagement and the dispute; whether the dates apply is decided once the dispute row is locked.
    let annualAtSend = false;
    const lockSendReport = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
      if (effectiveSentAt) annualAtSend = await lockAnnualDisclosureForSend(tx, currentDispute);
    };
    const underDisputeLock = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
      const [locked] = await tx
        .select({
          outcome: disputes.outcome,
          responseReceivedAt: disputes.responseReceivedAt,
          sentAt: disputes.sentAt,
          responseDeadline: disputes.responseDeadline,
          escalationHistory: disputes.escalationHistory,
          escalationPath: disputes.escalationPath,
          responseChannel: disputes.responseChannel,
          responseDocumentUrl: disputes.responseDocumentUrl,
          scoreImpact: disputes.scoreImpact,
          reasonCodes: disputes.reasonCodes,
          submissionMethod: disputes.submissionMethod,
          trackingNumber: disputes.trackingNumber,
          letterContextSnapshot: disputes.letterContextSnapshot,
        })
        .from(disputes)
        .where(eq(disputes.id, id))
        .limit(1)
        .for('update');
      if (locked) previous = locked;
      // These writes were allowed only because the row read earlier had not been sent. A repeated send is not one: it
      // dates the dispute consistently below.
      const writesAsUnsent = reasonCodes !== undefined || (sentAt !== undefined && !sentAt) || status === 'draft' || status === 'ready';
      if (writesAsUnsent && !currentDispute.sentAt && locked?.sentAt) throw new DisputeChangedError();
      // A send that arrives after another one must repeat what was stored; it never silently replaces the day, the
      // method or the tracking number.
      if ((status === 'sent' || status === 'submitted') && locked?.sentAt) {
        const day = sentAt ?? submissionDate;
        const differs = (day && formatLetterDate(new Date(day)) !== formatLetterDate(locked.sentAt))
          || (locked.submissionMethod && submissionMethod !== undefined && submissionMethod !== locked.submissionMethod)
          || (locked.trackingNumber !== undefined && trackingNumber !== undefined && (trackingNumber || null) !== (locked.trackingNumber || null));
        if (differs) throw new DisputeChangedError();
      }
      const latest = {
        ...currentDispute,
        ...locked,
        letterContextSnapshot: locked && locked.letterContextSnapshot !== undefined
          ? locked.letterContextSnapshot
          : currentDispute.letterContextSnapshot,
      };
      if (sendingNow && latest.letterContextSnapshot !== currentDispute.letterContextSnapshot) {
        await assertDraftHistoryAnswersCurrent(tx, [latest]);
      } else if (markingReady && !locked?.sentAt) {
        await assertDraftHistoryAnswersCurrent(tx, [latest]);
      }
      // The same checks as above, on the locked row: a response may have been recorded, or the deadline extended,
      // since. An annual-disclosure date computed above still counts when it is the later one.
      if (outcome === 'no_response') {
        if (hasRecordedResponse(previous)) throw new NoResponseRefusedError(ALREADY_RESPONDED_ERROR);
        const annual = annualNoResponse && latest.sentAt ? calculateDisputeDeadlines(latest.sentAt, latest.escalationPath, true) : null;
        const deadlines = [previous.responseDeadline, annual?.responseDeadline].filter((value) => value != null);
        if (deadlines.length === 0 || deadlines.some((value) => value > new Date())) throw new NoResponseRefusedError(DEADLINE_OPEN_ERROR);
        // The annual-disclosure dates are written only when they are later than the ones on the row.
        if (annual && (!previous.responseDeadline || previous.responseDeadline < annual.responseDeadline)) {
          updateData.responseDeadline = annual.responseDeadline;
          updateData.escalationReadyAt = annual.escalationReadyAt;
        }
      }
      // An edit that keeps the send day keeps the dates already set (a 45-day extension among them). The Mark as Sent
      // dialog stores today as the current time and an earlier day as noon UTC, so only the business day counts.
      if (effectiveSentAt && !(previous.sentAt && formatLetterDate(new Date(effectiveSentAt)) === formatLetterDate(previous.sentAt))) {
        const { responseDeadline, escalationReadyAt } = calculateDisputeDeadlines(new Date(effectiveSentAt), latest.escalationPath, annualAtSend);
        updateData.responseDeadline = responseDeadline;
        updateData.escalationReadyAt = escalationReadyAt;
      }
      const history = locked?.escalationHistory ? JSON.parse(locked.escalationHistory) : [];
      updateData.escalationHistory = JSON.stringify([...history, historyEntry]);
      if (!outcome || previous.outcome === outcome) return;

      await tx.insert(disputeOutcomes).values({
        id: randomUUID(),
        disputeId: currentDispute.id,
        clientId: currentDispute.clientId,
        // A company letter's or CFPB complaint's bureau is a placeholder: its result says nothing about that bureau.
        bureau: isBureauDispute(currentDispute) ? currentDispute.bureau : null,
        round: currentDispute.round,
        outcome,
        responseType: responseType || status || currentDispute.status,
        responseChannel: responseChannel || latest.responseChannel,
        responseDate: responseReceivedAt ? new Date(responseReceivedAt) : new Date(),
        scoreImpact: scoreImpact ?? latest.scoreImpact ?? null,
        reasonCodes: Array.isArray(reasonCodes)
          ? JSON.stringify(reasonCodes)
          : reasonCodes ?? latest.reasonCodes ?? null,
        methodology: currentDispute.methodology,
        disputeType: currentDispute.disputeType,
        itemType: negativeItem?.itemType || null,
        // Outcomes are grouped by furnisher: a personal-information or secondary-bureau dispute names none.
        creditorName: currentDispute.itemKind === 'personal_info' || currentDispute.itemKind === 'secondary_bureau'
          ? null
          : encryptCreditorName(readableCreditorName(currentDispute.creditorName) || readableCreditorName(negativeItem?.creditorName)),
        analysisConfidence: analysisConfidence !== undefined
          ? Math.round(analysisConfidence)
          : currentDispute.analysisConfidence ?? null,
        responseDocumentUrl: outcome === 'no_response'
          ? null
          : selectedResponseDocument?.fileUrl ?? latest.responseDocumentUrl ?? null,
        notes: encryptUserText(responseNotes ?? null),
        createdBy: adminUser.id,
        createdAt: new Date(),
      });
      outcomeRecorded = true;
    };

    // Marking it sent goes through the submission gate: engagement, Compliance Gate and Cancellation Window checks, then
    // the first-package event and the dispute update in ONE transaction that holds the engagement row.
    if (markingSent) {
      await submitDispute({
        dispute: {
          ...currentDispute,
          id,
          alreadySent: !isUnsent,
        },
        updateData,
        actorUserId: adminUser.id,
        preflight,
        beforeLocks: lockSendReport,
        withinTransaction: underDisputeLock,
        letter: sendingNow && typeof letterContent === 'string' ? {
          disputeId: id,
          content: letterContent,
          source: 'manual',
          actorUserId: adminUser.id,
          acknowledgeWarnings: acknowledgeWarnings === true,
          expectedRevision: typeof expectedRevision === 'number' ? expectedRevision : undefined,
        } : undefined,
      });
    } else {
      await db.transaction(async (tx) => {
        // Before the dispute lock, as in submitDispute: neither a send nor a recorded result may slip in between the
        // history check of a letter being marked ready and its update.
        if (markingReady || outcome !== undefined || responseReceivedAt !== undefined) {
          await lockClientDisputeHistory(tx, currentDispute.clientId);
        }
        await underDisputeLock(tx);
        await tx.update(disputes).set(updateData).where(eq(disputes.id, id));
      });
    }

    logServerEvent({ level: 'info', event: 'server.app.api.admin.disputes.id.log', error: `[AUDIT] Dispute ${id} updated by admin ${adminUser.email}` });

    // A letter of a next-round list was mailed: the cycle moves ready -> sent once all of its
    // letters are. A failure leaves the dispute update in place; the next send retries the move.
    if (markingSent) await moveCycleAfterSentChange(currentDispute.disputeCycleId, adminUser.id);

    if (outcomeRecorded) {
      await recordLibraryOutcome({
        libraryId: currentDispute.letterTemplateId,
        previousOutcome: previous.outcome,
        nextOutcome: outcome,
      });
    }

    // Fetch updated dispute
    const [updatedDispute] = await db
      .select()
      .from(disputes)
      .where(eq(disputes.id, id))
      .limit(1);

    // Trigger email automations based on status/outcome changes
    try {
      // Dispute marked as sent
       if (sendingNow && effectiveSentAt && !previous.sentAt) {
        const responseDeadlineDate = updatedDispute.responseDeadline 
          ? formatLetterDate(new Date(updatedDispute.responseDeadline))
          : 'within 30 days';
        
        await triggerAutomation('dispute_sent', currentDispute.clientId, {
          dispute_count: 1,
          bureau_name: currentDispute.bureau.charAt(0).toUpperCase() + currentDispute.bureau.slice(1),
          creditor_name: readableCreditorName(updatedDispute.creditorName) || 'the disputed item',
          dispute_round: updatedDispute.round || 1,
          response_deadline: responseDeadlineDate,
          dispute_id: id,
        });
      }

      // Response received
      if (responseReceivedAt && !previous.responseReceivedAt) {
        await triggerAutomation('response_received', currentDispute.clientId, {
          bureau_name: currentDispute.bureau.charAt(0).toUpperCase() + currentDispute.bureau.slice(1),
          creditor_name: readableCreditorName(updatedDispute.creditorName) || 'the disputed item',
          dispute_round: updatedDispute.round || 1,
          dispute_id: id,
          outcome,
        });
      }

      // Item deleted - celebration email
      if (outcome === 'deleted' && previous.outcome !== 'deleted') {
        await triggerAutomation('item_deleted', currentDispute.clientId, {
          creditor_name: readableCreditorName(updatedDispute.creditorName) || 'Negative Item',
          bureau_name: currentDispute.bureau.charAt(0).toUpperCase() + currentDispute.bureau.slice(1),
          dispute_id: id,
        });
      }
    } catch (emailError) {
      // Log but don't fail the request if email fails
      logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.id.error', error: emailError });
    }

    // The review is already saved, so a recommendation that cannot be worked out must not report the save as failed.
    let recommendation: ReturnType<typeof getResponseReviewRecommendation> | null = null;
    let recommendationNote: string | null = null;
    if (outcome && isResponseReviewOutcome(outcome)) {
      try {
        recommendation = getResponseReviewRecommendation({
          outcome,
          currentRound: currentDispute.round || 1,
          bureau: currentDispute.bureau,
          companyLetter: isCompanyDispute(currentDispute),
          newFacts: outcome === 'verified' && currentDispute.negativeItemId
            ? (await loadNewFacts({
              clientId: currentDispute.clientId,
              negativeItemId: currentDispute.negativeItemId,
              bureau: currentDispute.bureau,
              cited: citedInChain(await loadDisputeChain(currentDispute.id)),
            })).map(fact => fact.description)
            : [],
        });
      } catch (recommendationError) {
        recommendationNote = 'The response was saved, but the next step could not be worked out from this dispute\'s history. Review the earlier letters before drafting again.';
        logServerEvent({ level: 'error', event: 'dispute.response_review.recommendation_failed', resourceType: 'dispute', resourceId: id, error: recommendationError });
      }
    }

    return NextResponse.json({
      dispute: {
        id: updatedDispute.id,
        status: updatedDispute.status,
        outcome: updatedDispute.outcome,
        response_notes: readableOptionalTextOrNotice(updatedDispute.responseNotes),
        response_document_id: updatedDispute.responseDocumentId,
        response_document_url: updatedDispute.responseDocumentUrl,
        tracking_number: updatedDispute.trackingNumber,
        response_channel: updatedDispute.responseChannel,
        submission_method: updatedDispute.submissionMethod,
        submission_recipient: updatedDispute.submissionRecipient,
        submission_proof_document_url: updatedDispute.submissionProofDocumentUrl,
        score_impact: updatedDispute.scoreImpact,
        analysis_confidence: updatedDispute.analysisConfidence,
        auto_selected: updatedDispute.autoSelected,
        sent_at: updatedDispute.sentAt?.toISOString(),
        response_deadline: updatedDispute.responseDeadline?.toISOString(),
        response_received_at: updatedDispute.responseReceivedAt?.toISOString(),
        updated_at: updatedDispute.updatedAt?.toISOString(),
      },
      next_round_dispute: null,
      next_cycle_recommendation: recommendation,
      recommendation_note: recommendationNote,
      message: 'Dispute updated successfully',
    });
  } catch (error) {
    if (error instanceof UnreadableEncryptedInputError) {
      return NextResponse.json({ error: 'Invalid dispute note or reason' }, { status: 400 });
    }
    if (error instanceof DisputeChangedError) {
      return NextResponse.json({ error: 'This dispute was sent while you were editing it. Reload and try again.', code: 'DISPUTE_CHANGED' }, { status: 409 });
    }
    if (error instanceof NoResponseRefusedError) return NextResponse.json({ error: error.message }, { status: 400 });
    const refusal = disputeRefusalResponse(error);
    if (refusal) return refusal;
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.id.error', error: error });
    return NextResponse.json(
      { error: 'Failed to update dispute' },
      { status: 500 }
    );
  }
}

// DELETE dispute
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;

  try {
    const [dispute] = await db
      .select()
      .from(disputes)
      .where(eq(disputes.id, id))
      .limit(1);

    if (!dispute) {
      return NextResponse.json({ error: 'Dispute not found' }, { status: 404 });
    }

    if (dispute.sentAt || dispute.status === 'sent' || dispute.status === 'resolved') {
      return NextResponse.json({ error: 'Sent or resolved disputes cannot be deleted' }, { status: 409 });
    }

    const deleted = await db.transaction(async (tx) => {
      // It may have been sent since it was read; a sent dispute is part of the client's history.
      const [removed] = await tx.delete(disputes)
        .where(and(eq(disputes.id, id), isNull(disputes.sentAt), or(isNull(disputes.status), notInArray(disputes.status, ['sent', 'resolved']))))
        .returning({ id: disputes.id });
      if (!removed) return false;
      await recordAdminActivity(tx, {
        actorUserId: adminUser.id,
        action: 'dispute.deleted',
        subjectType: 'dispute',
        subjectId: id,
        metadata: { clientId: dispute.clientId, status: dispute.status },
      });
      return true;
    });
    if (!deleted) {
      return NextResponse.json({ error: 'This dispute was sent or removed while you were deleting it. Reload and check it.' }, { status: 409 });
    }

    // Deleting the cycle's last unsent letter can complete the cycle (ready -> sent).
    await moveCycleAfterSentChange(dispute.disputeCycleId, adminUser.id);

    return NextResponse.json({ success: true, message: 'Dispute deleted' });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.id.error', error: error });
    return NextResponse.json({ error: 'Failed to delete dispute' }, { status: 500 });
  }
}
