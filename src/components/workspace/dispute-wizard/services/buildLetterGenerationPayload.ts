import { isHighRiskClaimType } from '@/lib/high-risk-claim-registry';
import { companyRecipientForItem, isCompanyRecipient, methodologyUsed } from './strategyFit';
import type { AIAnalysisSummary, DisputeItemKind, DisputeItemPayload, InquiryItem, NegativeItem, PersonalInfoItem } from '../types';
import type {
  LetterGenerationBuilderInput,
  LetterGenerationPayloadPlan,
  LetterGenerationRequestPlan,
  SelectedDisputeItemEntry,
  StaffFactDraft,
} from '../types/letter-generation';
import type { StaffItemFacts } from '@/lib/bureau-letter-templates';

/** How the wizard names one selected item across tables: `tradeline:<id>`, `inquiry:<id>`, `personal:<id>`. */
export function disputeItemKey(kind: DisputeItemKind, id: string): string {
  return `${kind}:${id}`;
}

function toTradelinePayload(item: NegativeItem): DisputeItemPayload {
  return {
    id: item.id,
    kind: 'tradeline',
    bureau: item.bureau,
    creditorName: item.creditor_name,
    originalCreditor: item.original_creditor,
    accountNumber: item.account_number,
    itemType: item.item_type,
    amount: item.amount,
    riskSeverity: item.risk_severity,
  };
}

function toPersonalPayload(item: PersonalInfoItem): DisputeItemPayload {
  return {
    id: item.id,
    kind: 'personal_info',
    bureau: item.bureau,
    itemType: `personal_info_${item.type}`,
    value: item.value,
  };
}

function toInquiryPayload(item: InquiryItem): DisputeItemPayload {
  return {
    id: item.id,
    kind: 'inquiry',
    bureau: item.bureau,
    creditorName: item.creditor_name,
    itemType: 'inquiry',
    inquiryDate: item.inquiry_date,
    inquiryType: item.inquiry_type,
    isPastFcraLimit: item.is_past_fcra_limit,
    daysSinceInquiry: item.days_since_inquiry,
  };
}

/** Every item the staff member selected, in tradeline, personal, inquiry order. */
export function buildSelectedDisputeItems(input: LetterGenerationBuilderInput): SelectedDisputeItemEntry[] {
  const selectedTradelines = input.negativeItems.filter(item => input.selectedItems.includes(item.id));
  const selectedPersonal = input.personalInfoItems.filter(item => input.selectedPersonalItems.includes(item.id));
  const selectedInquiries = input.inquiryItems.filter(item => input.selectedInquiryItems.includes(item.id));

  return [
    ...selectedTradelines.map(item => ({ kind: 'tradeline' as const, raw: item, payload: toTradelinePayload(item) })),
    ...selectedPersonal.map(item => ({ kind: 'personal_info' as const, raw: item, payload: toPersonalPayload(item) })),
    ...selectedInquiries.map(item => ({ kind: 'inquiry' as const, raw: item, payload: toInquiryPayload(item) })),
  ];
}

type LetterRecipientInput = Pick<LetterGenerationBuilderInput,
  'generationMethod' | 'effectiveSummary' | 'selectedMethodology' | 'strategies' | 'targetRecipient' | 'disputeRound'>;

/** A template prints the reason staff chose, except in a goodwill letter, which states none. */
export function needsStaffReason(input: LetterRecipientInput, item: Pick<NegativeItem, 'item_type'>): boolean {
  if (!itemGetsLetter(input, { kind: 'tradeline', payload: { itemType: item.item_type } })) return false;
  return !(isCompanyRecipient(input.targetRecipient) && methodology(input, input.effectiveSummary) === 'goodwill');
}

/** False for an item the chosen creditor or collector strategy does not suit: no letter is made for it. */
export function itemGetsLetter(input: LetterRecipientInput, entry: { kind: DisputeItemKind; payload: { itemType?: string } }): boolean {
  if (!isCompanyRecipient(input.targetRecipient)) return true;
  const code = methodology(input, input.effectiveSummary);
  const strategy = input.strategies?.find(candidate => candidate.code === code);
  return !strategy || companyRecipientForItem(strategy, entry.kind, entry.payload.itemType) !== null;
}

const PERSONAL_INFO_REASON_CODES = ['verification_required', 'inaccurate_reporting'];

function inquiryReasonCodes(item: InquiryItem): string[] {
  return [item.is_past_fcra_limit ? 'obsolete' : 'unauthorized_inquiry', 'verification_required'];
}

const DEFAULT_TRADELINE_REASON_CODES = ['verification_required', 'inaccurate_reporting'];

/**
 * AI mode: a tradeline carries the codes its own analysis chose. Without an
 * analysis it falls back to the summary's ordinary codes; a summary-level
 * high-risk code never spreads to an item the analysis did not flag.
 */
function aiTradelineReasonCodes(input: LetterGenerationBuilderInput, itemId: string): string[] {
  const analysis = input.effectiveAnalyses.find(result => result.itemId === itemId);
  if (analysis && analysis.autoReasonCodes.length > 0) return analysis.autoReasonCodes;
  const summaryCodes = (input.effectiveSummary?.allReasonCodes ?? []).filter(code => !isHighRiskClaimType(code));
  return summaryCodes.length > 0 ? summaryCodes : DEFAULT_TRADELINE_REASON_CODES;
}

/**
 * The reason codes for one item. Personal-information and inquiry codes follow
 * from the item data. A tradeline's code is the one the staff member chose
 * (template mode) or its own analysis chose (AI mode).
 */
export function entryReasonCodes(input: LetterGenerationBuilderInput, entry: SelectedDisputeItemEntry): string[] {
  if (entry.kind === 'personal_info') return PERSONAL_INFO_REASON_CODES;
  if (entry.kind === 'inquiry') return inquiryReasonCodes(entry.raw as InquiryItem);
  if (input.generationMethod === 'ai') return aiTradelineReasonCodes(input, entry.payload.id);
  const code = input.getItemReasonCode(entry.payload.id);
  return code ? [code] : [];
}

function reasonCodesForEntries(input: LetterGenerationBuilderInput, entries: SelectedDisputeItemEntry[]): string[] {
  return Array.from(new Set(entries.flatMap(entry => entryReasonCodes(input, entry))));
}

/** True when the item carries a claim that needs the client's own confirmation. */
export function entryHasHighRiskClaim(input: LetterGenerationBuilderInput, entry: SelectedDisputeItemEntry): boolean {
  return entryReasonCodes(input, entry).some(isHighRiskClaimType);
}

function buildPerItemInstructions(input: LetterGenerationBuilderInput): Record<string, string> {
  const perItemInstructions: Record<string, string> = {};
  if (input.generationMethod !== 'template') return perItemInstructions;

  input.selectedItems.forEach(itemId => {
    const typed = input.hasItemInstruction(itemId) ? input.getInstructionText(itemId) : '';
    if (typed) perItemInstructions[itemId] = typed;
  });

  return perItemInstructions;
}

function itemAppliesToBureau(input: LetterGenerationBuilderInput, entry: SelectedDisputeItemEntry, bureau: string): boolean {
  if (entry.kind === 'tradeline') {
    if (!input.itemAppearsOnBureau(entry.raw as NegativeItem, bureau)) return false;
    const roundBureaus = input.itemBureaus?.[entry.payload.id];
    return !roundBureaus || roundBureaus.includes(bureau.toLowerCase());
  }
  return entry.payload.bureau?.toLowerCase() === bureau.toLowerCase();
}

/** A wrong field belongs to one item at one bureau. */
export function staffFactKey(itemId: string, bureau: string): string {
  return `${itemId}:${bureau.toLowerCase()}`;
}

export interface StaffFactTarget {
  key: string;
  itemId: string;
  bureau: string;
  label: string;
}

/** Every item and bureau a bureau letter will be written for, so staff can state facts for each. */
export function staffFactTargets(input: LetterGenerationBuilderInput): StaffFactTarget[] {
  if (input.targetRecipient !== 'bureau') return [];
  return buildSelectedDisputeItems(input).flatMap(entry => input.selectedBureaus
    .filter(bureau => itemAppliesToBureau(input, entry, bureau))
    .map(bureau => ({
      key: staffFactKey(entry.payload.id, bureau),
      itemId: entry.payload.id,
      bureau,
      label: entry.payload.creditorName || (entry.kind === 'personal_info' ? (entry.payload.value ?? 'Personal information') : 'Selected account'),
    })));
}

const typed = (value: string | undefined) => value?.trim() ?? '';

/** True when some but not all three parts of a wrong field are filled in. */
export function isPartialWrongField(draft: StaffFactDraft | undefined): boolean {
  const filled = [draft?.field, draft?.reported, draft?.accurate].filter(part => typed(part)).length;
  return filled > 0 && filled < 3;
}

function staffFactsField(
  input: LetterGenerationBuilderInput,
  entries: SelectedDisputeItemEntry[],
  bureau: string,
): { staffFactsByItem?: Record<string, StaffItemFacts> } {
  if (input.targetRecipient !== 'bureau') return {};
  const facts = entries.flatMap((entry): Array<[string, StaffItemFacts]> => {
    const key = staffFactKey(entry.payload.id, bureau);
    const draft = input.staffFacts?.[key];
    if (!draft) return [];
    const questions = input.historyQuestions?.[key];
    // Only a template letter states a wrong field; the frivolous reason also decides whether a letter is allowed.
    const complete = input.generationMethod === 'template' && typed(draft.field) && typed(draft.reported) && typed(draft.accurate);
    const earlierDisputeId = questions?.earlierResult?.disputes[0]?.id?.trim();
    const differentItemIds = (questions?.differentItem?.disputes ?? [])
      .map(dispute => dispute.id.trim())
      .filter(Boolean);
    const item: StaffItemFacts = {
      ...(complete ? { wrongField: { field: typed(draft.field), reported: typed(draft.reported), accurate: typed(draft.accurate) } } : {}),
      ...(typed(draft.frivolousReason) ? { frivolousReason: typed(draft.frivolousReason) } : {}),
      ...(draft.earlierResult && earlierDisputeId ? { earlierResult: { disputeId: earlierDisputeId, result: draft.earlierResult } } : {}),
      ...(draft.differentItem && differentItemIds.length > 0 ? { differentItem: { disputeIds: differentItemIds } } : {}),
    };
    return Object.keys(item).length > 0 ? [[entry.payload.id, item]] : [];
  });
  return facts.length > 0 ? { staffFactsByItem: Object.fromEntries(facts) } : {};
}

/** An item from the round list (prefill). Only letters made of these carry the cycle id. */
function isRoundEntry(input: LetterGenerationBuilderInput, entry: SelectedDisputeItemEntry): boolean {
  return Boolean(input.itemBureaus?.[entry.payload.id]);
}

/**
 * The cycle id goes only on a letter whose items are all round items: the server refuses a cycle
 * id on a letter with no round item, or with round and other items mixed.
 */
function cycleField(input: LetterGenerationBuilderInput, entries: SelectedDisputeItemEntry[]): { disputeCycleId?: string } {
  if (!input.disputeCycleId || entries.length === 0 || !entries.every(entry => isRoundEntry(input, entry))) return {};
  return { disputeCycleId: input.disputeCycleId };
}

function evidenceDocumentIds(input: LetterGenerationBuilderInput): string[] | undefined {
  return input.selectedEvidenceIds.length > 0 ? input.selectedEvidenceIds : undefined;
}

/** Date-only, exactly as typed, so no time zone moves it. */
function dunningField(input: LetterGenerationBuilderInput, entries: SelectedDisputeItemEntry[], methodologyToUse: string): { dunningNoticeDate?: string } {
  // One date belongs to one debt: it goes only with the letter about the single selected tradeline.
  const isThatDebt = input.selectedItems.length === 1 && entries.length === 1 && entries[0].payload.id === input.selectedItems[0];
  return isThatDebt && methodologyToUse === 'debt_validation' && input.dunningNoticeDate
    ? { dunningNoticeDate: input.dunningNoticeDate }
    : {};
}

function methodology(input: LetterRecipientInput, summary: AIAnalysisSummary | null): string {
  return methodologyUsed({
    generationMethod: input.generationMethod,
    recommended: summary?.recommendedMethodology,
    selected: input.selectedMethodology,
    recipient: input.targetRecipient,
    round: input.disputeRound,
    strategies: input.strategies,
  });
}

interface RequestContext {
  methodologyToUse: string;
  bureausToUse: string[];
  perItemInstructions: Record<string, string> | undefined;
  evidenceIds: string[] | undefined;
}

function combinedRequests(
  input: LetterGenerationBuilderInput,
  entries: SelectedDisputeItemEntry[],
  context: RequestContext,
): LetterGenerationRequestPlan[] {
  const bureausWithItems = context.bureausToUse.filter(bureau => entries.some(entry => itemAppliesToBureau(input, entry, bureau)));
  return bureausWithItems.map(bureau => {
    const entriesForThisBureau = entries.filter(entry => itemAppliesToBureau(input, entry, bureau));
    const itemsForThisBureau = entriesForThisBureau.map(entry => entry.payload);
    return {
      key: `combined-${bureau}-${itemsForThisBureau.map(item => item.id).join('-')}`,
      bureau,
      combined: true,
      itemId: itemsForThisBureau[0]?.id || '',
      itemIds: itemsForThisBureau.map(item => item.id),
      items: itemsForThisBureau,
      body: {
        clientId: input.selectedClientId,
        disputeItems: itemsForThisBureau,
        bureau,
        disputeType: input.selectedDisputeType,
        round: input.disputeRound,
        targetRecipient: input.targetRecipient,
        priorDisputeId: input.priorDisputeId || undefined,
        reasonCodes: reasonCodesForEntries(input, entriesForThisBureau),
        // The letter prints each item's reasons with that item.
        reasonCodesByItem: Object.fromEntries(entriesForThisBureau.map(entry => [entry.payload.id, entryReasonCodes(input, entry)])),
        customReason: input.customReason || undefined,
        combineItems: true,
        methodology: context.methodologyToUse,
        perItemInstructions: context.perItemInstructions,
        generationMethod: input.generationMethod,
        // No metro2Violations: a combined letter's findings are decided by the server for this bureau's items only.
        evidenceDocumentIds: context.evidenceIds,
        requestManualReview: input.requestManualReview,
        ...staffFactsField(input, entriesForThisBureau, bureau),
        ...cycleField(input, entriesForThisBureau),
        ...dunningField(input, entriesForThisBureau, context.methodologyToUse),
      },
    };
  });
}

function singleRequests(
  input: LetterGenerationBuilderInput,
  entries: SelectedDisputeItemEntry[],
  context: RequestContext,
): LetterGenerationRequestPlan[] {
  const itemBureauPairs = entries.flatMap(entry => {
    if (input.targetRecipient !== 'bureau') return [{ entry, bureau: entry.payload.bureau || 'transunion' }];
    return context.bureausToUse.filter(bureau => itemAppliesToBureau(input, entry, bureau)).map(bureau => ({ entry, bureau }));
  });

  // A creditor or collector letter has its own recipient per item; an item the strategy does not suit gets none.
  const strategy = isCompanyRecipient(input.targetRecipient)
    ? input.strategies?.find(candidate => candidate.code === context.methodologyToUse)
    : undefined;
  const addressed = itemBureauPairs.flatMap(pair => {
    if (!strategy) return [{ ...pair, recipient: input.targetRecipient }];
    const recipient = companyRecipientForItem(strategy, pair.entry.kind, pair.entry.payload.itemType);
    return recipient ? [{ ...pair, recipient }] : [];
  });

  return addressed.map(({ entry, bureau, recipient }) => {
    const itemInstruction = input.generationMethod === 'template' && entry.kind === 'tradeline'
      ? input.getInstructionText(entry.payload.id)
      : input.customReason || undefined;

    return {
      key: `single-${bureau}-${entry.payload.id}`,
      bureau,
      combined: false,
      itemKind: entry.kind,
      itemId: entry.payload.id,
      items: [entry.payload],
      body: {
        clientId: input.selectedClientId,
        disputeItems: [entry.payload],
        bureau: input.targetRecipient === 'bureau' ? bureau : entry.payload.bureau || 'transunion',
        disputeType: input.selectedDisputeType,
        round: input.disputeRound,
        targetRecipient: recipient,
        priorDisputeId: input.priorDisputeId || undefined,
        reasonCodes: entryReasonCodes(input, entry),
        customReason: itemInstruction || undefined,
        creditorName: entry.payload.creditorName,
        itemType: entry.payload.itemType,
        amount: entry.payload.amount,
        methodology: context.methodologyToUse,
        disputeInstruction: itemInstruction,
        generationMethod: input.generationMethod,
        // A bureau letter's findings are decided by the server, which ignores the request's list; only other recipients use it.
        metro2Violations: input.generationMethod === 'ai' && entry.kind === 'tradeline' && input.targetRecipient !== 'bureau'
          ? input.effectiveAnalyses.find(analysis => analysis.itemId === entry.payload.id)?.metro2Violations
          : undefined,
        evidenceDocumentIds: context.evidenceIds,
        requestManualReview: input.requestManualReview,
        ...staffFactsField(input, [entry], bureau),
        ...cycleField(input, [entry]),
        ...dunningField(input, [entry], context.methodologyToUse),
      },
    };
  });
}

/**
 * Plans one request per letter. Each request carries only its own items'
 * reason codes, because the server applies every code in a request to every
 * item in it. In combine mode an item with a high-risk claim therefore gets
 * its own letter, so a blocked item never blocks the combined one.
 * `excludedItemKeys` leaves out items that cannot be generated yet.
 */
export function buildLetterGenerationPayload(input: LetterGenerationBuilderInput): LetterGenerationPayloadPlan {
  const excluded = input.excludedItemKeys;
  const selectedDisputeItems = buildSelectedDisputeItems(input)
    .filter(entry => !excluded?.has(disputeItemKey(entry.kind, entry.payload.id)));
  const reasonCodesToUse = reasonCodesForEntries(input, selectedDisputeItems);
  const methodologyToUse = methodology(input, input.effectiveSummary);
  const perItemInstructions = buildPerItemInstructions(input);
  const context: RequestContext = {
    methodologyToUse,
    bureausToUse: input.targetRecipient === 'bureau' ? input.selectedBureaus : ['direct'],
    perItemInstructions: input.generationMethod === 'template' ? perItemInstructions : undefined,
    evidenceIds: evidenceDocumentIds(input),
  };

  if (selectedDisputeItems.length === 0) {
    return { selectedDisputeItems, reasonCodesToUse, methodologyToUse, requests: [] };
  }

  if (input.combineItemsPerBureau && input.targetRecipient === 'bureau') {
    const highRisk = selectedDisputeItems.filter(entry => entryHasHighRiskClaim(input, entry));
    const ordinary = selectedDisputeItems.filter(entry => !entryHasHighRiskClaim(input, entry));
    // Round items and other items never share a combined letter (see cycleField).
    const roundItems = input.disputeCycleId ? ordinary.filter(entry => isRoundEntry(input, entry)) : [];
    const otherItems = input.disputeCycleId ? ordinary.filter(entry => !isRoundEntry(input, entry)) : ordinary;
    const requests = [
      ...combinedRequests(input, roundItems, context),
      ...combinedRequests(input, otherItems, context),
      ...singleRequests(input, highRisk, context),
    ];
    return { selectedDisputeItems, reasonCodesToUse, methodologyToUse, requests };
  }

  const requests = singleRequests(input, selectedDisputeItems, context);
  return { selectedDisputeItems, reasonCodesToUse, methodologyToUse, requests };
}
