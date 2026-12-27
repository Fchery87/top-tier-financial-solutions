import { companyStrategyRefusal, goodwillCollectionRefusal } from '@/lib/disputes/strategy-recipient';
import { lintRefusalBody } from '@/lib/letter-rendering/lint-refusal';
import { clientArchivedResponse } from '@/lib/client-workspace/client-active';
import { NextRequest, NextResponse } from 'next/server';
import { isRefusedUserText, PLAIN_TEXT_INPUT_ERROR } from '@/lib/request-validation';
import { z } from 'zod';
import { REASON_CODE_DESCRIPTIONS } from '@/lib/letter-rendering/letter-prompt-data';
import { db } from '@/db/client';
import { clients, inquiryDisputes, personalInfoDisputes } from '@/db/schema';
import { loadEvidenceDocuments } from '@/lib/client-documents/evidence';
import { and, eq } from 'drizzle-orm';
import { generateUniqueDisputeLetter, generateMultiItemDisputeLetter, DISPUTE_REASON_CODES } from '@/lib/ai-letter-generator';
import { BureauTemplateRefusedError, MAX_HISTORY_QUESTION_DISPUTE_IDS, bureauItemLabel, maskLongNumbers } from '@/lib/bureau-letter-templates';
import { EARLIER_ITEM_RESULTS } from '@/lib/earlier-item-results';
import { prepareBureauLetter, type PreparedBureauLetter } from '@/lib/disputes/bureau-letter-facts';
import { TEMPLATE_USED_NOTICE } from '@/lib/letter-generation-notice';
import { selectLibraryForGeneration } from '@/lib/letter-generation-library';
import { requireLatestApprovedReportForClient } from '@/lib/parser-review-gate';
import { DOCUMENT_TYPE_LABELS } from '@/lib/dispute-evidence';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { decideHighRiskClaims, disputeItemRefs, highRiskConfirmationRequiredBody, type DisputeItemRef } from '@/lib/high-risk-claim-gate';
import { deriveTargetRecipient, isGoodwillRequest } from '@/lib/dispute-policy-decision';
import type { DraftItemSnapshotInput } from '@/lib/dispute-draft-generator';
import { createDisputeDraft, disputeRefusalResponse } from '@/lib/disputes/create-and-submit';
import { ACCOUNT_NUMBER_UNREADABLE_BODY, AccountNumberUnreadableError } from '@/lib/disputes/account-number-refusal';
import { loadEffectiveAccountNumbers } from '@/lib/disputes/effective-account-number';
import { decideEscalation, loadDisputeChain } from '@/lib/dispute-escalation-decision';
import { findAwaitingClientConfirmation } from '@/lib/dispute-evidence';
import { logServerEvent } from '@/lib/server-logger';
import { findNotDisputingItemIds, loadClientNegativeItems, NEGATIVE_ITEM_NOT_FOUND_BODY, NOT_DISPUTABLE_BODY, type EffectiveNegativeItem } from '@/lib/report-view/effective-items';
import { resolveDunningNoticeDate } from '@/lib/disputes/dunning-notice';
import { bureauMailingAddress } from '@/lib/bureau-address';
import { bureauLetterReasons } from '@/lib/disputes/bureau-letter-reasons';
import { letterIdentityIncompleteBody, tryLoadLetterConsumerIdentity } from '@/lib/letter-consumer-identity';
import { loadDisputeCycle, moveCycleToReady, type DisputeCycleDetail } from '@/lib/next-round-store';
import { buildCfpbPacket } from '@/lib/cfpb-packets/store';
import { cfpbRefusalResponse } from '@/lib/cfpb-packets/refusal';
import { decryptPersonalInfoDisputeData, readableCreditorName, readableDecryptedValue } from '@/lib/db-encryption';
import { PERSONAL_INFO_UNREADABLE_BODY } from '@/lib/disputes/personal-info-refusal';
import { isInvalidDunningNoticeDate, parseDunningNoticeDate, type RecipientAddress } from '@/lib/non-bureau-dispute';
import { RECIPIENT_NAME_MISMATCH_BODY, recipientNameMismatch, recipientAddressRequired, recipientNeedsAddress, resolveRecipientAddress } from '@/lib/recipient-address';
import { normalizeCreditorName } from '@/lib/creditor-address-store';

import { normalizeDisputeItemKind, type DisputeItemKind } from '@/lib/high-risk-claim-registry';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { sensitiveLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';

interface DisputeItemPayload {
  id: string;
  /** The wizard sends `personal` for personal information; `canonicalItemKind` reads either spelling. */
  kind?: DisputeItemKind | 'personal' | 'secondary_bureau';
  bureau?: string | null;
  creditorName?: string;
  originalCreditor?: string | null;
  accountNumber?: string | null;
  itemType?: string;
  amount?: number | null;
  value?: string | null;
  inquiryDate?: string | null;
  dateReported?: string | null;
  riskSeverity?: string | null;
}

const itemInstructionsSchema = z.record(z.string(), z.string().max(2000));
const reasonCodesByItemSchema = z.record(z.string(), z.array(z.string()).max(40));
/** The only facts the browser may state, per item: everything else comes from the database. */
const typedText = (max: number) => z.string().trim().min(1).max(max);
// The field's name says whether a bare number in its values is money or an account number.
const wrongFieldSchema = z.strictObject({ field: typedText(200), reported: typedText(2000), accurate: typedText(2000) })
  .transform(({ field, reported, accurate }) => ({
    field: maskLongNumbers(field), reported: maskLongNumbers(reported, field), accurate: maskLongNumbers(accurate, field),
  }));
const earlierResultSchema = z.union([
  z.enum(EARLIER_ITEM_RESULTS).transform(result => ({ disputeId: '', result })),
  z.strictObject({
    disputeId: z.string().trim().max(200).optional(),
    result: z.enum(EARLIER_ITEM_RESULTS),
  }).transform(({ disputeId, result }) => ({ disputeId: disputeId ?? '', result })),
]);
const differentItemSchema = z.union([
  z.literal(true).transform(() => ({ disputeIds: [] as string[] })),
  z.strictObject({
    disputeIds: z.array(z.string().trim().max(200)).max(MAX_HISTORY_QUESTION_DISPUTE_IDS).optional(),
  }).transform(({ disputeIds }) => ({ disputeIds: disputeIds ?? [] })),
]);
const staffFactsSchema = z.record(z.string().min(1), z.strictObject({
  wrongField: wrongFieldSchema.optional(),
  frivolousReason: typedText(2000).transform(text => maskLongNumbers(text)).optional(),
  earlierResult: earlierResultSchema.optional(),
  differentItem: differentItemSchema.optional(),
}));

/** Fact fields this route no longer takes. */
function hasRetiredFactFields(body: Record<string, unknown>): boolean {
  const retired = ['bureauTemplateFacts', 'bureauTemplateFactsByItem', 'wrongField', 'frivolousReason'];
  const items = Array.isArray(body.disputeItems) ? body.disputeItems : [];
  return retired.some(key => body[key] !== undefined)
    || items.some(item => item && typeof item === 'object' && retired.some(key => key in item));
}

/** The canonical item kind (typed-dispute-items vocabulary) of a payload's `kind`. */
function canonicalItemKind(kind: DisputeItemPayload['kind']): 'tradeline' | 'personal_info' | 'inquiry' | 'secondary_bureau' {
  if (kind === 'secondary_bureau') return 'secondary_bureau';
  return normalizeDisputeItemKind(kind) ?? 'tradeline';
}

/** A stored negative item as a letter item, from its effective (staff-corrected) values. */
function itemPayloadFrom(item: EffectiveNegativeItem, bureau: string, accountNumber: string | null): DisputeItemPayload {
  return {
    id: item.id,
    kind: 'tradeline',
    bureau,
    creditorName: item.creditorName,
    originalCreditor: item.originalCreditor,
    accountNumber,
    itemType: item.itemType,
    amount: item.amount,
    dateReported: item.dateReported?.toISOString(),
    riskSeverity: item.riskSeverity,
  };
}

/**
 * Every negative item id the request names, whichever field carries it: tradeline entries in
 * disputeItems (their id, or a negativeItemId on the entry), negativeItemIds and negativeItemId.
 */
function requestedNegativeItemIds(body: { disputeItems?: unknown; negativeItemIds?: unknown; negativeItemId?: unknown }): string[] {
  const fromPayloads = Array.isArray(body.disputeItems)
    ? body.disputeItems.flatMap((payload) => {
      if (!payload || typeof payload !== 'object') return [];
      const entry = payload as { id?: unknown; kind?: unknown; negativeItemId?: unknown };
      const ids: unknown[] = [entry.negativeItemId];
      if (entry.kind === undefined || entry.kind === null || entry.kind === 'tradeline') ids.push(entry.id);
      return ids.filter((id): id is string => typeof id === 'string' && id.length > 0);
    })
    : [];
  const listed = Array.isArray(body.negativeItemIds) ? body.negativeItemIds.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
  const single = typeof body.negativeItemId === 'string' && body.negativeItemId ? [body.negativeItemId] : [];
  return [...fromPayloads, ...listed, ...single];
}

/** The items the letter will be about, as the two branches below choose them. */
function letterItemRefs(body: {
  combineItems?: unknown;
  disputeItems?: unknown;
  negativeItemIds?: unknown;
  negativeItemId?: unknown;
}): DisputeItemRef[] {
  const payloadRefs = disputeItemRefs(body.disputeItems);
  const negativeItemIds = Array.isArray(body.negativeItemIds)
    ? body.negativeItemIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  if (body.combineItems && (payloadRefs.length > 0 || negativeItemIds.length > 0)) {
    return payloadRefs.length > 0 ? payloadRefs : negativeItemIds.map(id => ({ kind: 'tradeline' as const, id }));
  }
  if (payloadRefs.length > 0) return [payloadRefs[0]];
  return typeof body.negativeItemId === 'string' && body.negativeItemId
    ? [{ kind: 'tradeline', id: body.negativeItemId }]
    : [];
}

const OPEN_CYCLE_STATUSES: ReadonlySet<string> = new Set(['draft', 'ready']);
const BUREAU_FLAGS = { transunion: 'onTransunion', experian: 'onExperian', equifax: 'onEquifax' } as const;
const BUREAU_LABELS: Record<keyof typeof BUREAU_FLAGS, string> = { transunion: 'TransUnion', experian: 'Experian', equifax: 'Equifax' };

type CycleCheck = { ok: true; cycle: DisputeCycleDetail | null } | { ok: false; response: NextResponse };

/**
 * A letter generated from a next-round list (wizard prefill) names its dispute cycle. The cycle
 * must be this client's and still open (draft, or ready while the round's other letters are
 * generated). For a bureau letter, every round item in it must still be in its round entry for
 * that bureau and still be reported by that bureau on its effective (staff-corrected) flags: a
 * correction after the item was added may have turned the bureau off.
 */
async function checkDisputeCycle(body: Record<string, unknown>, clientId: string, bureau: string): Promise<CycleCheck> {
  const raw = body.disputeCycleId;
  if (raw === undefined || raw === null) return { ok: true, cycle: null };
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > 200) {
    return { ok: false, response: NextResponse.json({ error: 'disputeCycleId must be a round list id', code: 'INVALID_VALUE' }, { status: 400 }) };
  }

  let cycle: DisputeCycleDetail | null;
  try {
    cycle = await loadDisputeCycle(raw);
  } catch {
    // Drizzle errors echo query parameters; log only the target.
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.generate.letter.cycle.error', resourceType: 'dispute_cycle', resourceId: raw });
    return { ok: false, response: NextResponse.json({ error: 'Failed to load the round list' }, { status: 500 }) };
  }
  if (!cycle || cycle.clientId !== clientId) {
    return { ok: false, response: NextResponse.json({ error: 'Round list not found', code: 'DISPUTE_CYCLE_NOT_FOUND' }, { status: 404 }) };
  }
  if (!OPEN_CYCLE_STATUSES.has(cycle.status)) {
    return { ok: false, response: NextResponse.json({ error: 'This round list was already used', code: 'DISPUTE_CYCLE_NOT_OPEN' }, { status: 409 }) };
  }

  // The cycle covers only letters about its own items. A request with no round item would consume
  // the list or attach an unrelated letter to it; a request mixing round and other items would put
  // those other items in the round. The wizard sends round items in their own letters.
  const entries = new Map(cycle.selection.map((entry) => [entry.itemId || entry.negativeItemId, entry]));
  const refs = letterItemRefs(body);
  const roundRefs = refs.filter((ref) => {
    const entry = entries.get(ref.id);
    const entryKind = entry?.itemKind || 'tradeline';
    return entry && entryKind === ref.kind && entries.has(ref.id);
  });
  const roundIds = [...new Set(roundRefs.map((ref) => ref.id))];
  if (roundIds.length === 0) {
    return { ok: false, response: NextResponse.json({ error: 'None of these items is in the round list', code: 'NOT_IN_ROUND' }, { status: 409 }) };
  }
  if (refs.some((ref) => !roundRefs.some((candidate) => candidate.kind === ref.kind && candidate.id === ref.id))) {
    return { ok: false, response: NextResponse.json({
      error: 'Items outside the round list must be sent in their own letter',
      code: 'MIXED_ROUND_REQUEST',
    }, { status: 409 }) };
  }

  const bureauKey = bureau.toLowerCase();
  // Only tradelines have a per-bureau report to check; an inquiry or personal item lettered with them changes nothing.
  const tradelineIds = [...new Set(roundRefs.filter((ref) => ref.kind === 'tradeline').map((ref) => ref.id))];
  if (tradelineIds.length === 0) return { ok: true, cycle };
  if ((body.targetRecipient ?? 'bureau') !== 'bureau' || !(bureauKey in BUREAU_FLAGS)) return { ok: true, cycle };
  const flag = BUREAU_FLAGS[bureauKey as keyof typeof BUREAU_FLAGS];

  const notInEntry = tradelineIds.filter((id) => !entries.get(id)?.bureaus.includes(bureauKey as never));
  if (notInEntry.length > 0) {
    return { ok: false, response: NextResponse.json({
      error: `This item is not in the round list for ${BUREAU_LABELS[bureauKey as keyof typeof BUREAU_FLAGS]}`,
      code: 'BUREAU_NOT_IN_ROUND',
      items: notInEntry.map((negativeItemId) => ({ negativeItemId, bureau: bureauKey })),
    }, { status: 409 }) };
  }

  // Only this client's items: a round entry naming another client's item is refused, not lettered.
  const byId = await loadClientNegativeItems(clientId, tradelineIds);
  if (!byId) return { ok: false, response: NextResponse.json(NEGATIVE_ITEM_NOT_FOUND_BODY, { status: 404 }) };
  const dropped = tradelineIds.filter((id) => byId.get(id)?.[flag] !== true);
  if (dropped.length > 0) {
    const names = dropped.map((id) => byId.get(id)?.creditorName || 'An item').join(', ');
    return { ok: false, response: NextResponse.json({
      error: `${names} is no longer reported by ${BUREAU_LABELS[bureauKey as keyof typeof BUREAU_FLAGS]}. Remove that bureau from the round list or correct the item first.`,
      code: 'BUREAU_NOT_REPORTED',
      items: dropped.map((negativeItemId) => ({ negativeItemId, bureau: bureauKey })),
    }, { status: 409 }) };
  }
  return { ok: true, cycle };
}

/** draft -> ready once a letter of the round is saved. A failure leaves the saved letter in place. */
async function markRoundLettersGenerated(cycle: DisputeCycleDetail | null, actorUserId: string): Promise<void> {
  if (!cycle) return;
  try {
    await moveCycleToReady({ cycleId: cycle.id, actorUserId, now: new Date() });
  } catch {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.generate.letter.cycle_ready.error', resourceType: 'dispute_cycle', resourceId: cycle.id });
  }
}

/**
 * The mailing address of a non-bureau letter, resolved for the letter's own creditor. A combined letter has one
 * recipient, so its items must all be for one creditor; a bureau or CFPB letter needs none.
 */
async function resolveLetterRecipient(input: {
  recipient: string;
  names: string[];
  override: unknown;
  inline: unknown;
}): Promise<{ ok: true; address: RecipientAddress | undefined } | { ok: false; response: NextResponse }> {
  if (!recipientNeedsAddress(input.recipient)) return { ok: true, address: undefined };
  const names = [...new Set(input.names.map(name => normalizeCreditorName(name)))];
  if (names.length > 1) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'A letter to a creditor or collector covers one creditor; create one letter per creditor', code: 'MIXED_RECIPIENTS' },
        { status: 400 },
      ),
    };
  }
  const creditor = input.names[0] ?? '';
  if (recipientNameMismatch(input.override, creditor)) {
    return { ok: false, response: NextResponse.json(RECIPIENT_NAME_MISMATCH_BODY, { status: 400 }) };
  }
  const address = await resolveRecipientAddress({
    name: creditor,
    entityType: input.recipient === 'collector' ? 'collector' : 'furnisher',
    inline: input.inline,
  });
  if (!address) return { ok: false, response: NextResponse.json(recipientAddressRequired(creditor), { status: 400 }) };
  return { ok: true, address };
}

async function validateAdmin() {
  return requireCapability('disputes:write');
}

async function postHandler(request: NextRequest) {
  const adminUser = await validateAdmin();
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  }

  try {
    const body = await request.json();
    const {
      clientId,
      negativeItemId,
      negativeItemIds, // Support for multiple items
      disputeItems, // New: generic dispute item payloads
      bureau,
      disputeType,
      round,
      targetRecipient,
      reasonCodes: requestedReasonCodes,
      customReason,
      combineItems, // Flag to indicate combined letter mode
      methodology, // NEW: Dispute methodology (factual, metro2_compliance, etc.)
      metro2Violations: requestedMetro2Violations, // NEW: Specific Metro 2 field violations
      evidenceDocumentIds, // Optional: enclosures (evidence document ids, either table); never evidence of a claim
      priorDisputeId,
      recipientAddress: inlineRecipientAddress,
      dunningNoticeDate,
      generationMethod,
      perItemInstructions,
      staffFactsByItem: requestedStaffFacts,
    } = body;
    const engagementIdFromBody: string | null = typeof body.serviceEngagementId === 'string' && body.serviceEngagementId ? body.serviceEngagementId : null;
    const resolvedRequestedRecipient = deriveTargetRecipient({ targetRecipient, disputeType, methodology });

    if (!clientId || !bureau) {
      return NextResponse.json(
        { error: 'Client ID and bureau are required' },
        { status: 400 }
      );
    }

    if (Array.isArray(disputeItems) && disputeItems.some((item) =>
      item && typeof item === 'object' && isRefusedUserText((item as { accountNumber?: unknown }).accountNumber),
    )) {
      return NextResponse.json({ error: PLAIN_TEXT_INPUT_ERROR }, { status: 400 });
    }

    // A bureau letter is addressed from the bureau list; other recipients carry 'direct' and their own address.
    if (resolvedRequestedRecipient === 'bureau' && !bureauMailingAddress(String(bureau))) {
      return NextResponse.json({ error: 'Unknown bureau' }, { status: 400 });
    }

    if (generationMethod !== undefined && generationMethod !== 'ai' && generationMethod !== 'template') {
      return NextResponse.json({ error: 'generationMethod must be ai or template' }, { status: 400 });
    }
    // With no choice made the template writes the letter and no AI provider is called.
    const templateOnly = generationMethod !== 'ai';
    const instructions = itemInstructionsSchema.safeParse(perItemInstructions ?? {});
    if (!instructions.success) {
      return NextResponse.json({ error: 'perItemInstructions must be text of up to 2000 characters per item' }, { status: 400 });
    }
    const staffFacts = staffFactsSchema.safeParse(requestedStaffFacts ?? {});
    const reasonsByItem = reasonCodesByItemSchema.safeParse(body.reasonCodesByItem ?? {});
    if (!reasonsByItem.success) {
      return NextResponse.json({ error: 'reasonCodesByItem must list reason codes for each item' }, { status: 400 });
    }
    if (!staffFacts.success || hasRetiredFactFields(body)) {
      return NextResponse.json({ error: 'Only a wrong field, a frivolous-notice reason, this item’s earlier result and that a possible match is a different item may be entered for each item', code: 'INVALID_BUREAU_TEMPLATE_FACTS' }, { status: 400 });
    }

    const strategyRefusal = companyStrategyRefusal({ methodology, disputeType, targetRecipient });
    if (strategyRefusal) {
      return NextResponse.json({ error: strategyRefusal }, { status: 400 });
    }
    if (isInvalidDunningNoticeDate(dunningNoticeDate)) {
      return NextResponse.json({ error: 'dunningNoticeDate must be a past or present date as YYYY-MM-DD' }, { status: 400 });
    }
    // One notice date belongs to one debt and only a debt-validation letter states it. Every item a letter lists is
    // one of the debts it asks about.
    const debtCount = new Set(letterItemRefs(body).map(ref => ref.id)).size;
    if (typeof dunningNoticeDate === 'string' && methodology !== 'debt_validation') {
      return NextResponse.json({ error: 'A collection notice date applies only to a debt-validation letter' }, { status: 400 });
    }
    if (typeof dunningNoticeDate === 'string' && debtCount > 1) {
      return NextResponse.json({ error: 'One collection notice date cannot cover several debts. Send it with one debt at a time.' }, { status: 400 });
    }

    const archived = await clientArchivedResponse(clientId);
    if (archived) return archived;

    // A goodwill letter asks a creditor for a courtesy and states no reason.
    const goodwill = isGoodwillRequest({ targetRecipient: resolvedRequestedRecipient, disputeType, methodology });
    if (!goodwill && (!requestedReasonCodes || requestedReasonCodes.length === 0)) {
      return NextResponse.json(
        { error: 'At least one reason code is required' },
        { status: 400 }
      );
    }
    // An unknown code is dropped, never printed or sent to a provider.
    const knownReasonCodes: string[] = (Array.isArray(requestedReasonCodes) ? requestedReasonCodes : [])
      .filter((code: unknown): code is string => typeof code === 'string' && Object.hasOwn(REASON_CODE_DESCRIPTIONS, code));
    if (!goodwill && knownReasonCodes.length === 0) {
      return NextResponse.json({ error: 'Choose a reason from the list', code: 'INVALID_VALUE' }, { status: 400 });
    }

    // A not-disputing item never goes into a letter, whichever way the request names it: the server
    // does not trust the wizard to leave it out. Free-form entries match no stored item and pass.
    if ((await findNotDisputingItemIds(clientId, requestedNegativeItemIds(body))).length > 0) {
      return NextResponse.json(NOT_DISPUTABLE_BODY, { status: 409 });
    }

    // Every stored item the request names, whichever field carries it, must be this client's own: a
    // wizard entry or a stray negativeItemId must not tie a letter to another client's item.
    const namedItemIds = requestedNegativeItemIds(body);
    const namedItems = namedItemIds.length > 0 ? await loadClientNegativeItems(clientId, namedItemIds) : new Map<string, EffectiveNegativeItem>();
    if (!namedItems) {
      return NextResponse.json(NEGATIVE_ITEM_NOT_FOUND_BODY, { status: 404 });
    }
    const goodwillRefusal = goodwillCollectionRefusal({ methodology, disputeType }, [...namedItems.values()].map(item => item.itemType));
    if (goodwillRefusal) {
      return NextResponse.json({ error: goodwillRefusal }, { status: 400 });
    }

    // A letter states the Effective account number of the stored tradeline (staff corrections applied), never a value
    // the wizard sent for it; entries that are not stored tradelines keep what staff typed.
    const effectiveAccountNumbers = await loadEffectiveAccountNumbers(namedItemIds);
    const withEffectiveAccountNumber = (payload: DisputeItemPayload): DisputeItemPayload => {
      const stored = [(payload as { negativeItemId?: string }).negativeItemId, payload.kind === undefined || payload.kind === 'tradeline' ? payload.id : undefined]
        .find((id): id is string => typeof id === 'string' && effectiveAccountNumbers.has(id));
      if (!stored) return payload;
      // The names come from the same Effective Value item as the account number: a stored tradeline's creditor is never
      // the name the request carried, so the address lookup and the letter agree with the corrected record.
      const effective = namedItems.get(stored);
      return {
        ...payload,
        ...(effective ? { creditorName: effective.creditorName, originalCreditor: effective.originalCreditor } : {}),
        accountNumber: effectiveAccountNumbers.get(stored) ?? null,
      };
    };

    // A personal-information item is read from the client's own stored row, never from what the request carried:
    // a missing row or another client's id is a 404. The decrypted read is audited.
    const withStoredPersonalInfo = async (payload: DisputeItemPayload): Promise<DisputeItemPayload | null | 'unreadable'> => {
      if (canonicalItemKind(payload.kind) !== 'personal_info') return payload;
      const [row] = await db.select().from(personalInfoDisputes)
        .where(and(eq(personalInfoDisputes.id, payload.id), eq(personalInfoDisputes.clientId, clientId))).limit(1);
      if (!row || row.clientId !== clientId) return null;
      const personal = decryptPersonalInfoDisputeData(row);
      const value = readableDecryptedValue(personal.value);
      if (!value) return 'unreadable';
      await recordSensitiveRead(db, {
        actorUserId: adminUser.id,
        route: '/api/workspace/disputes/generate-letter',
        requestId: request.headers.get('x-request-id') ?? crypto.randomUUID(),
        kind: 'client_record',
        clientId,
      });
      return { ...payload, kind: 'personal_info', creditorName: 'Personal Information', value, itemType: personal.type };
    };

    const cycleCheck = await checkDisputeCycle({ ...body, targetRecipient: resolvedRequestedRecipient }, clientId, bureau);
    if (!cycleCheck.ok) return cycleCheck.response;
    const disputeCycle = cycleCheck.cycle;

    // Findings are decided here from the database, for this bureau only, never from what the request carried: the
    // analysis of each item reported on this bureau (Effective Values, medical-debt rules, FCRA clock), then the
    // Cross-Bureau Mismatches, Item Timeline and tradeline findings. A request's own metro2Violations are not used.
    const tradelineIds = letterItemRefs(body).filter(ref => ref.kind === 'tradeline').map(ref => ref.id);
    const crossBureau = resolvedRequestedRecipient === 'bureau'
      ? await bureauLetterReasons({ clientId, itemIds: tradelineIds, bureau, round: typeof round === 'number' ? round : 1, reasonCodes: knownReasonCodes })
      : { reasonCodes: knownReasonCodes, metro2Violations: requestedMetro2Violations, findingsByItem: {}, reasonCodesByItem: {} as Record<string, string[]> };
    const { reasonCodes, metro2Violations } = crossBureau;

    // Policy is decided here from the database; a caller-supplied
    // `policyDecision` or confirmation flag is never trusted (ADR 0001).
    const claimDecision = await decideHighRiskClaims({
      clientId,
      reasonCodes,
      items: letterItemRefs(body),
      recipient: { targetRecipient: resolvedRequestedRecipient, disputeType, methodology },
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
    // The collection notice date is recorded on the dispute only: no letter or prompt carries it. A request that leaves
    // it out keeps the one recorded for the same recipient (a regeneration), where a date sent now would be accepted.
    const noticeDateApplies = methodology === 'debt_validation' && debtCount <= 1;
    const dunningFor = async (creditorName: string | null | undefined) => {
      if (!noticeDateApplies && dunningNoticeDate !== null) return undefined;
      return recipientNeedsAddress(resolvedRecipient)
        ? resolveDunningNoticeDate({ requested: dunningNoticeDate, clientId, itemIds: letterItemRefs(body).map(ref => ref.id), creditorName })
        : parseDunningNoticeDate(dunningNoticeDate);
    };

    if (resolvedRecipient === 'cfpb') {
      // The packet carries the client's records: reading it needs clients:read as well, like the mail packet routes.
      if (!await requireCapability('clients:read')) {
        return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
      }
      const requestedItemIds = [
        ...(Array.isArray(disputeItems) ? disputeItems.map(item => item?.id) : []),
        ...(Array.isArray(negativeItemIds) ? negativeItemIds : []),
        typeof negativeItemId === 'string' ? negativeItemId : null,
      ].filter((itemId): itemId is string => typeof itemId === 'string' && itemId.length > 0);
      const uniqueRequestedItemIds = [...new Set(requestedItemIds)];
      if (uniqueRequestedItemIds.length !== 1) {
        return NextResponse.json({ error: 'CFPB generation requires exactly one item per eligible CRA predecessor' }, { status: 400 });
      }
      if (typeof priorDisputeId !== 'string' || !priorDisputeId.trim()) {
        return NextResponse.json({ error: 'A prior CRA dispute is required before CFPB generation', reason: 'missing_cra_dispute' }, { status: 409 });
      }
      const history = await loadDisputeChain(priorDisputeId);
      const decision = decideEscalation({
        history,
        plan: {
          nextRound: round || 1,
          targetRecipient: 'cfpb',
          disputeType: 'fcra_violation_notice',
          methodology: 'factual',
          reasonCodes,
          customReason: customReason || 'CFPB complaint packet',
        },
      });
      if (decision.kind === 'blocked') {
        return NextResponse.json({ error: decision.message, reason: decision.eligibility.reason, eligible_at: decision.eligibility.eligibleAt?.toISOString() || null }, { status: 409 });
      }
      if (history[0]?.clientId !== clientId) {
        return NextResponse.json({ error: 'The prior CRA dispute does not belong to this client' }, { status: 409 });
      }
      const craDispute = history.find(entry => entry.targetRecipient === 'bureau' && entry.sentAt !== null);
      if (
        !craDispute
        || craDispute.clientId !== clientId
        || craDispute.negativeItemId !== uniqueRequestedItemIds[0]
      ) {
        return NextResponse.json({ error: 'The prior CRA dispute does not match the selected item' }, { status: 409 });
      }
      try {
        const packet = await buildCfpbPacket(priorDisputeId, {
          actorUserId: adminUser.id,
          route: '/api/workspace/disputes/generate-letter',
          requestId: crypto.randomUUID(),
        }, { allowCraPredecessor: true });
        return NextResponse.json({ cfpb_packet: packet.packet });
      } catch (error) {
        const refusal = cfpbRefusalResponse(error);
        if (refusal) return refusal;
        throw error;
      }
    }

    const confirmationDisputeId = [body.disputeId, body.dispute_id, priorDisputeId].find(
      (value): value is string => typeof value === 'string' && value.trim().length > 0,
    );
    if (confirmationDisputeId) {
      const awaitingConfirmation = await findAwaitingClientConfirmation(confirmationDisputeId);
      if (awaitingConfirmation) {
        return NextResponse.json({ error: 'High-risk evidence packet is awaiting client confirmation' }, { status: 409 });
      }
    }

    const reportGate = await requireLatestApprovedReportForClient(clientId);
    if (!reportGate.allowed) {
      return NextResponse.json(
        { error: reportGate.reason || 'The latest credit report must be approved before letter generation.' },
        { status: 409 }
      );
    }

    // Get client info
    const [client] = await db
      .select()
      .from(clients)
      .where(eq(clients.id, clientId))
      .limit(1);

    if (!client) {
      return NextResponse.json({ error: 'Client not found' }, { status: 404 });
    }

    // Every letter is written from the decrypted identity; refuse before
    // generating rather than print ciphertext or a letter with no address.
    const identityResult = await tryLoadLetterConsumerIdentity(clientId);
    if (!identityResult.ok) {
      return NextResponse.json(letterIdentityIncompleteBody(identityResult.error), { status: 409 });
    }
    const consumer = identityResult.identity;

    let enclosures: { documentType: string; documentName: string }[] = [];
    const enclosureIds: string[] = Array.isArray(evidenceDocumentIds)
      ? evidenceDocumentIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];
    if (enclosureIds.length > 0) {
      const evidenceDocs = await loadEvidenceDocuments({ id: client.id }, enclosureIds);
      const ownedIds = new Set(evidenceDocs.map(doc => doc.id));
      if (enclosureIds.some(id => !ownedIds.has(id))) {
        return NextResponse.json({ error: 'Evidence documents must belong to the client' }, { status: 400 });
      }

      enclosures = evidenceDocs.map(doc => ({
        documentType: doc.fileType || 'other',
        documentName: DOCUMENT_TYPE_LABELS[doc.fileType as keyof typeof DOCUMENT_TYPE_LABELS] || doc.fileName,
      }));
    }

    const mapPayloadToItemData = (payload?: DisputeItemPayload | null) => ({
      creditorName: payload?.creditorName || (canonicalItemKind(payload?.kind) === 'personal_info' ? 'Personal Information' : payload?.kind === 'inquiry' ? 'Inquiry' : 'Unknown Creditor'),
      originalCreditor: payload?.originalCreditor || undefined,
      accountNumber: payload?.accountNumber || undefined,
      // The disputed personal value is not an account number: it is never masked as one.
      disputedValue: canonicalItemKind(payload?.kind) === 'personal_info' ? payload?.value || undefined : undefined,
      itemType: payload?.itemType || 'unknown',
      amount: payload?.amount || undefined,
      dateReported: payload?.dateReported || payload?.inquiryDate || undefined,
      bureau: payload?.bureau || bureau,
    });

    const mapPayloadToSnapshot = (payload: DisputeItemPayload): DraftItemSnapshotInput => ({
      id: payload.id,
      kind: canonicalItemKind(payload.kind),
      bureau: payload.bureau || bureau,
      creditorName: payload.creditorName,
      originalCreditor: payload.originalCreditor,
      accountNumber: payload.accountNumber,
      itemType: payload.itemType,
      amount: payload.amount,
      dateReported: payload.dateReported,
      inquiryDate: payload.inquiryDate,
    });

    // A bureau letter is written from the recorded history of each item. A refusal is raised here, before anything
    // is generated or saved, whichever way the letter is written.
    const prepareFor = async (payloads: DisputeItemPayload[]): Promise<PreparedBureauLetter | null> => {
      if (resolvedRecipient !== 'bureau') return null;
      const prepared = await prepareBureauLetter({
        clientId,
        bureau,
        items: payloads.map(payload => {
          const data = mapPayloadToItemData(payload);
          const kind = canonicalItemKind(payload.kind);
          return { id: payload.id, kind, label: bureauItemLabel({ ...data, kind }), name: data.creditorName, itemType: data.itemType };
        }),
        staffFacts: staffFacts.data,
        findingsByItem: crossBureau.findingsByItem,
        requestedDisputeType: disputeType,
        round: typeof round === 'number' ? round : 1,
        reasonCodes: knownReasonCodes,
        reasonCodesByItem: Object.fromEntries(payloads.map(payload => [payload.id, chosenReasons(payload.id)])),
        now: new Date(),
      });
      // New evidence the letter states is enclosed with it and tied to the dispute.
      prepared.documentIds.forEach((id, index) => {
        if (enclosureIds.includes(id)) return;
        enclosureIds.push(id);
        enclosures.push(prepared.enclosures[index]);
      });
      // The template writes a follow-up whatever was asked for; staff are told when they asked for AI.
      if (prepared.followUp && !templateOnly) prepared.warnings.push(TEMPLATE_USED_NOTICE);
      return prepared;
    };
    // The codes staff chose for this item. An item left out of the per-item list never takes another item's reasons. The request's codes are its own only
    // when the letter covers it alone, or when nothing is listed per item and no account is in the letter.
    const chosenReasons = (itemId: string): string[] => {
      const refs = letterItemRefs(body);
      const shared = refs.length === 1
        || (Object.keys(reasonsByItem.data).length === 0 && refs.every(ref => ref.kind !== 'tradeline'));
      return Object.hasOwn(reasonsByItem.data, itemId)
        ? reasonsByItem.data[itemId].filter(code => knownReasonCodes.includes(code))
        : shared ? knownReasonCodes : [];
    };
    /** With the codes of its own findings. */
    const itemReasons = (itemId: string): string[] =>
      [...new Set([...chosenReasons(itemId), ...(crossBureau.reasonCodesByItem[itemId] ?? [])])];
    const snapshotWithFacts = (payload: DisputeItemPayload, prepared: PreparedBureauLetter | null): DraftItemSnapshotInput => ({
      ...mapPayloadToSnapshot(payload),
      staffFacts: prepared && Object.hasOwn(staffFacts.data, payload.id) ? staffFacts.data[payload.id] : undefined,
      historyBasis: prepared?.historyBasis[payload.id],
      bureauTemplate: prepared?.templates[payload.id],
    });

    // Handle multi-item combined letter
    if (combineItems && ((disputeItems && disputeItems.length > 0) || (negativeItemIds && negativeItemIds.length > 0))) {
      // Use provided dispute items if available, otherwise fetch legacy negative items
      let itemPayloads: DisputeItemPayload[];
      if (disputeItems && disputeItems.length > 0) {
        itemPayloads = (disputeItems as DisputeItemPayload[]).filter(Boolean).map(withEffectiveAccountNumber);
      } else {
        // Effective values: staff corrections apply. Not-disputing items were refused above.
        // Every id must be one of this client's items; an unknown or foreign id is refused, not dropped.
        const ids: string[] = negativeItemIds || [];
        const byId = await loadClientNegativeItems(clientId, ids);
        if (!byId) return NextResponse.json(NEGATIVE_ITEM_NOT_FOUND_BODY, { status: 404 });
        itemPayloads = ids
          .map((itemId) => byId.get(itemId))
          .filter((item): item is EffectiveNegativeItem => Boolean(item))
          .map((item) => itemPayloadFrom(item, bureau, effectiveAccountNumbers.get(item.id) ?? null));
      }

      const withStoredValues: DisputeItemPayload[] = [];
      for (const payload of itemPayloads.filter(Boolean) as DisputeItemPayload[]) {
        const loaded = await withStoredPersonalInfo(payload);
        if (loaded === 'unreadable') return NextResponse.json(PERSONAL_INFO_UNREADABLE_BODY, { status: 422 });
        if (!loaded) return NextResponse.json({ error: 'Dispute item not found' }, { status: 404 });
        withStoredValues.push(loaded);
      }
      const validItems = withStoredValues;

      if (validItems.length === 0) {
        return NextResponse.json({ error: 'No valid items found' }, { status: 400 });
      }

      // As for a letter about it alone, each account in a template letter needs a reason: chosen, or from a finding.
      const unreasoned = templateOnly && !goodwill
        ? validItems.filter(item => canonicalItemKind(item.kind) === 'tradeline' && itemReasons(item.id).length === 0)
        : [];
      if (unreasoned.length > 0) {
        return NextResponse.json({
          error: `Choose a reason for each account in this letter. None is recorded for ${unreasoned.map(item => mapPayloadToItemData(item).creditorName).join(', ')}.`,
          code: 'REASON_REQUIRED',
        }, { status: 400 });
      }

      const combinedRecipient = await resolveLetterRecipient({
        recipient: resolvedRecipient,
        names: validItems.map(item => mapPayloadToItemData(item).creditorName),
        override: body.recipientName,
        inline: inlineRecipientAddress,
      });
      if (!combinedRecipient.ok) return combinedRecipient.response;
      const recipientAddress = combinedRecipient.address;
      const dunningRecord = await dunningFor(validItems[0] ? mapPayloadToItemData(validItems[0]).creditorName : null);

      const prepared = await prepareFor(validItems);

      // Generate combined letter. A template uses no library entry, so none is chosen or credited for it.
      const combinedSelection = templateOnly || prepared?.followUp ? undefined : await selectLibraryForGeneration({
        round: typeof round === 'number' ? round : 1,
        targetRecipient: resolvedRecipient,
        bureau,
        itemType: validItems[0]?.itemType || 'unknown',
        reasonCodes,
        methodology: methodology || undefined,
      });
      const generation = await generateMultiItemDisputeLetter({
        disputeType: disputeType || 'standard',
        round: typeof round === 'number' ? round : 1,
        targetRecipient: resolvedRecipient,
        clientData: consumer,
        items: validItems.map(item => ({
          id: item.id,
          kind: canonicalItemKind(item.kind),
          ...mapPayloadToItemData(item),
          bureauFacts: prepared?.facts[item.id],
          // Each item states its own reasons, with those its own findings added.
          reasonCodes: itemReasons(item.id),
          // Only the deterministic template prints an item's instruction; a provider never receives it.
          instruction: templateOnly && Object.hasOwn(instructions.data, item.id) ? instructions.data[item.id].trim() || undefined : undefined,
        })),
        templateOnly,
        bureau: bureau,
        reasonCodes: reasonCodes,
        customReason: customReason,
         methodology: methodology,
         recipientAddress,
        metro2Violations: metro2Violations,
        enclosures: enclosures,
        librarySelection: combinedSelection,
      });

      const persistedDraft = await createDisputeDraft({
        citedFindings: metro2Violations,
        clientId,
        serviceEngagementId: engagementIdFromBody,
        bureau,
        negativeItemId: validItems.length === 1 && validItems[0]?.kind === 'tradeline' ? validItems[0].id : null,
        itemKind: validItems.length === 1 ? canonicalItemKind(validItems[0]?.kind) : undefined,
        itemId: validItems.length === 1 ? validItems[0]?.id : null,
        disputeReason: reasonCodes.join(', ') || 'Goodwill request',
        disputeType: disputeType || 'standard',
        round: typeof round === 'number' ? round : 1,
        reasonCodes,
        policyDecision,
        escalationPath: resolvedRecipient,
        priorDisputeId: priorDisputeId || null,
        methodology: methodology || null,
        letterContent: generation.letter,
        generatedByAi: generation.source === 'ai',
        // A combined non-bureau letter is single-creditor, so its creditor identifies the recipient for later reuse.
        creditorName: validItems.length === 1 || recipientNeedsAddress(resolvedRecipient) ? validItems[0]?.creditorName : null,
        accountNumber: validItems.length === 1 ? validItems[0]?.accountNumber : null,
         items: validItems.map(item => snapshotWithFacts(item, prepared)),
        selection: combinedSelection,
        actorUserId: adminUser.id,
         evidencePacketIds: [...new Set([...evidencePacketIds, ...(prepared?.evidencePacketIds ?? [])])],
         enclosureIds,
         dunningNoticeDate: dunningRecord,
         disputeCycleId: disputeCycle?.id,
      });
      await markRoundLettersGenerated(disputeCycle, adminUser.id);

      return NextResponse.json({
        dispute_id: persistedDraft.disputeId,
        revision: persistedDraft.revision,
        letter_content: generation.letter,
        generation_source: generation.source,
        generation_failure_reason: generation.failureReason ?? null,
        client_name: consumer.fullName,
        bureau: bureau,
        round: typeof round === 'number' ? round : 1,
        dispute_type: disputeType || 'standard',
        reason_codes: reasonCodes,
        item_count: validItems.length,
        item_ids: validItems.map((i: DisputeItemPayload) => i.id),
        warnings: prepared?.warnings ?? [],
        combined: true,
        library_selection: combinedSelection,
      });
    }

    // Single item letter (original behavior)
    let itemPayload: DisputeItemPayload | null = null;
    if (disputeItems && disputeItems.length > 0) {
        itemPayload = withEffectiveAccountNumber(disputeItems[0]);
      if (canonicalItemKind(itemPayload.kind) === 'personal_info') {
        const loaded = await withStoredPersonalInfo(itemPayload);
        if (loaded === 'unreadable') return NextResponse.json(PERSONAL_INFO_UNREADABLE_BODY, { status: 422 });
        if (!loaded) return NextResponse.json({ error: 'Dispute item not found' }, { status: 404 });
        itemPayload = loaded;
      } else if (itemPayload.kind === 'inquiry') {
        const [row] = await db.select().from(inquiryDisputes).where(eq(inquiryDisputes.id, itemPayload.id)).limit(1);
        if (row && row.clientId === clientId) {
          const creditorName = readableCreditorName(row.creditorName);
          if (!creditorName) return NextResponse.json({ error: 'The stored inquiry creditor cannot be read.' }, { status: 422 });
          itemPayload = { ...itemPayload, creditorName, itemType: row.inquiryType || 'inquiry', inquiryDate: row.inquiryDate?.toISOString() };
        }
      }
    } else if (negativeItemId) {
      const item = (await loadClientNegativeItems(clientId, [negativeItemId]))?.get(negativeItemId);
      if (!item) return NextResponse.json(NEGATIVE_ITEM_NOT_FOUND_BODY, { status: 404 });
      itemPayload = itemPayloadFrom(item, bureau, effectiveAccountNumbers.get(item.id) ?? null);
    }

    // Generate the letter using AI
    const payloadData = mapPayloadToItemData(itemPayload || body);
    const singleRecipient = await resolveLetterRecipient({
      recipient: resolvedRecipient,
      names: [payloadData.creditorName],
      override: body.recipientName,
      inline: inlineRecipientAddress,
    });
    if (!singleRecipient.ok) return singleRecipient.response;
    const recipientAddress = singleRecipient.address;
    const dunningRecord = await dunningFor(payloadData.creditorName);
    const prepared = await prepareFor([itemPayload || {
      id: negativeItemId || 'generated-item', kind: 'tradeline' as const, bureau,
      creditorName: payloadData.creditorName, itemType: payloadData.itemType,
    }]);
    const selection = templateOnly || prepared?.followUp ? undefined : await selectLibraryForGeneration({
      round: typeof round === 'number' ? round : 1,
      targetRecipient: resolvedRecipient,
      bureau,
      itemType: payloadData.itemType,
      reasonCodes,
      methodology: methodology || undefined,
    });

    const snapshotItem: DisputeItemPayload = itemPayload || {
      id: negativeItemId || 'generated-item',
      kind: 'tradeline',
      bureau,
      creditorName: payloadData.creditorName,
      originalCreditor: payloadData.originalCreditor,
      accountNumber: payloadData.accountNumber,
      itemType: payloadData.itemType,
      amount: payloadData.amount,
      dateReported: payloadData.dateReported,
    };

    const generation = await generateUniqueDisputeLetter({
      disputeType: disputeType || 'standard',
      round: typeof round === 'number' ? round : 1,
      targetRecipient: resolvedRecipient,
      methodology: methodology,
      metro2Violations: metro2Violations,
      enclosures: enclosures,
      clientData: consumer,
      itemData: {
        creditorName: payloadData.creditorName,
        originalCreditor: payloadData.originalCreditor,
        accountNumber: payloadData.accountNumber,
        itemType: payloadData.itemType,
        amount: payloadData.amount,
        dateReported: payloadData.dateReported,
        disputedValue: payloadData.disputedValue,
        bureau,
        kind: canonicalItemKind(snapshotItem.kind),
        bureauFacts: prepared?.facts[snapshotItem.id],
      },
      reasonCodes,
       customReason: customReason,
       recipientAddress,
       librarySelection: selection,
       templateOnly,
    });

    const persistedDraft = await createDisputeDraft({
      citedFindings: metro2Violations,
      clientId,
      serviceEngagementId: engagementIdFromBody,
      bureau,
      negativeItemId: snapshotItem.kind === 'tradeline' ? negativeItemId || snapshotItem.id : null,
      disputeReason: reasonCodes.join(', ') || 'Goodwill request',
      disputeType: disputeType || 'standard',
      round: typeof round === 'number' ? round : 1,
      itemKind: canonicalItemKind(snapshotItem.kind),
      itemId: snapshotItem.id,
      reasonCodes,
      policyDecision,
      escalationPath: resolvedRecipient,
      priorDisputeId: priorDisputeId || null,
      methodology: methodology || null,
      letterContent: generation.letter,
      generatedByAi: generation.source === 'ai',
      creditorName: payloadData.creditorName,
      accountNumber: payloadData.accountNumber,
      items: [snapshotWithFacts(snapshotItem, prepared)],
      selection,
      actorUserId: adminUser.id,
       evidencePacketIds: [...new Set([...evidencePacketIds, ...(prepared?.evidencePacketIds ?? [])])],
       enclosureIds,
       dunningNoticeDate: dunningRecord,
      disputeCycleId: disputeCycle?.id,
    });
    await markRoundLettersGenerated(disputeCycle, adminUser.id);

    return NextResponse.json({
      dispute_id: persistedDraft.disputeId,
      revision: persistedDraft.revision,
      letter_content: generation.letter,
      generation_source: generation.source,
      generation_failure_reason: generation.failureReason ?? null,
      client_name: consumer.fullName,
      bureau: bureau,
      round: typeof round === 'number' ? round : 1,
      dispute_type: disputeType || 'standard',
      reason_codes: reasonCodes,
      warnings: prepared?.warnings ?? [],
      combined: false,
      library_selection: selection,
    });
  } catch (error) {
    if (error instanceof AccountNumberUnreadableError) {
      return NextResponse.json(ACCOUNT_NUMBER_UNREADABLE_BODY, { status: 422 });
    }
    if (error instanceof BureauTemplateRefusedError) {
      return NextResponse.json({
        error: error.message,
        code: error.code,
        missing_fact: error.missingFact,
        ...(error.questions.length > 0 ? {
          history_questions: error.questions.map(question => ({
            item_id: question.itemId,
            bureau: question.bureau,
            question: question.kind,
            disputes: question.disputes.map(dispute => ({ id: dispute.id, sent_date: dispute.sentDate })),
            ...(question.historyChanged ? { history_changed: true } : {}),
          })),
        } : {}),
      }, { status: 422 });
    }
    if (isLetterLintBlockedError(error)) {
      return NextResponse.json(lintRefusalBody(error), { status: 422 });
    }
    const refusal = disputeRefusalResponse(error);
    if (refusal) return refusal;
    logServerEvent({ level: 'error', event: 'server.app.api.admin.disputes.generate.letter.error', error: error });
    return NextResponse.json(
      { error: 'Failed to generate letter' },
      { status: 500 }
    );
  }
}

function isLetterLintBlockedError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'LETTER_LINT_BLOCKED';
}

export async function GET() {
  const adminUser = await validateAdmin();
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
  }

  // Return available reason codes
  return NextResponse.json({
    reason_codes: DISPUTE_REASON_CODES,
    dispute_types: [
      { code: 'standard', label: 'Standard Bureau Dispute' },
      { code: 'method_of_verification', label: 'Method of Verification' },
      { code: 'direct_creditor', label: 'Direct to Creditor (courtesy)' },
      { code: 'debt_validation', label: 'Debt Validation' },
      { code: 'goodwill', label: 'Goodwill Request' },
      { code: 'cease_desist', label: 'Cease and Desist' },
    ],
    target_recipients: [
      { code: 'bureau', label: 'Credit Bureau' },
      { code: 'creditor', label: 'Creditor/Furnisher' },
      { code: 'collector', label: 'Collection Agency' },
    ],
  });
}

export const POST = rateLimited(sensitiveLimiter)(postHandler);
