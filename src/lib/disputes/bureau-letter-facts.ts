/**
 * The recorded facts behind a bureau letter, read from the database: earlier sent bureau disputes of each item, new
 * facts after a verified result, and the reporting period. The browser supplies only the wrong field and the
 * frivolous-notice reason, which are passed through per item.
 */
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditAccounts, disputeOutcomes, disputes, inquiryDisputes, negativeItems, personalInfoDisputes } from '@/db/schema';
import { decryptPersonalInfoDisputeData, decryptSnapshotItem, readableAccountNumber, readableCreditorName, readableDecryptedValue } from '@/lib/db-encryption';
import { matchAccount, matchNamedItem, type ClientAccounts, type ItemMatch, type NamedRow, type PriorItem } from '@/lib/disputes/earlier-dispute-match';
import {
  chooseBureauLetterTemplate,
  isBureauFollowUp,
  BureauTemplateRefusedError,
  MAX_HISTORY_QUESTION_DISPUTE_IDS,
  type BureauItemKind,
  type BureauLetterFacts,
  type BureauLetterTemplate,
  type BureauRefusalFact,
  type EarlierBureauDispute,
  type HistoryDisputeRef,
  type HistoryQuestion,
  type ReportingPeriod,
  type StaffItemFacts,
} from '@/lib/bureau-letter-templates';
import { EARLIER_ITEM_RESULTS } from '@/lib/earlier-item-results';
import { loadEvidenceDocuments } from '@/lib/client-documents/evidence';
import { factForLetter } from '@/lib/dispute-automation';
import { DOCUMENT_TYPE_LABELS } from '@/lib/dispute-evidence';
import { isBureauDispute } from '@/lib/dispute-policy-decision';
import { getObsolescenceClock, daysUntilExpiration } from '@/lib/fcra-clock';
import { businessDate, formatCalendarDate } from '@/lib/letter-rendering/letter-dates';
import { citedInChain, loadNewFacts } from '@/lib/new-facts';
import { loadEffectiveNegativeItems } from '@/lib/report-view/effective-items';

type DisputeRow = typeof disputes.$inferSelect;
type OutcomeRow = typeof disputeOutcomes.$inferSelect;

export interface BureauFactsItem {
  id: string;
  kind: BureauItemKind;
  label: string;
  /** The stored creditor name and type, for matching an item that is not a tradeline. */
  name?: string;
  itemType?: string;
}

export interface BureauEvidence {
  packetIds: string[];
  documents: Array<{ id: string; documentType: string; documentName: string }>;
}

export interface LoadBureauLetterFactsInput {
  clientId: string;
  bureau: string;
  items: BureauFactsItem[];
  staffFacts?: Record<string, StaffItemFacts>;
  findingsByItem?: Record<string, string[]>;
  requestedDisputeType?: string | null;
  round?: number;
  /** The codes staff or the automation chose, without those added from findings. */
  reasonCodes: string[];
  /** The codes chosen for one item, in place of the letter's. */
  reasonCodesByItem?: Record<string, string[]>;
  now: Date;
}

function parseJson(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

type SnapshotEntry = { id?: string; kind?: string; bureauTemplate?: string; creditorName?: string; accountNumber?: string; itemType?: string };

function snapshotItems(row: DisputeRow): SnapshotEntry[] {
  const items = parseJson(row.letterContextSnapshot)?.items;
  return Array.isArray(items)
    ? items.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object')).map(entry => decryptSnapshotItem(entry) as SnapshotEntry)
    : [];
}

function covers(row: DisputeRow, item: BureauFactsItem): boolean {
  if (item.kind === 'tradeline' && row.negativeItemId === item.id) return true;
  if ((row.itemKind ?? 'tradeline') === item.kind && row.itemId === item.id) return true;
  return snapshotItems(row).some(entry => entry.id === item.id && (!entry.kind || entry.kind === item.kind));
}

/** What the dispute recorded about each item it covered, to recognise one that has since been imported again. */
function priorItems(row: DisputeRow): PriorItem[] {
  const entries: PriorItem[] = snapshotItems(row).map(entry => ({
    id: entry.id,
    kind: entry.kind === 'personal' ? 'personal_info' : entry.kind ?? 'tradeline',
    creditorName: readableDecryptedValue(entry.creditorName) ?? undefined,
    accountNumber: readableDecryptedValue(entry.accountNumber) ?? undefined,
    itemType: entry.itemType,
  }));
  const linked = row.negativeItemId ?? row.itemId;
  if (linked && !entries.some(entry => entry.id === linked)) {
    entries.push({
      id: linked,
      kind: row.itemKind ?? 'tradeline',
      creditorName: row.creditorName ? readableCreditorName(row.creditorName) ?? undefined : undefined,
      accountNumber: readableAccountNumber(row.accountNumber) ?? undefined,
    });
  }
  return entries;
}

const coveredSeveralItems = (row: DisputeRow) =>
  new Set(snapshotItems(row).map((entry, index) => `${entry.kind}:${entry.id ?? index}`)).size > 1;

/** Whether the dispute is certainly, or only possibly, about this item. */
function matchDispute(row: DisputeRow, item: BureauFactsItem, bureau: string, accounts: ClientAccounts | null, named: NamedRow[]): ItemMatch {
  if (covers(row, item)) return { level: 'certain', priorIds: [] };
  if (item.kind !== 'tradeline') return matchNamedItem(priorItems(row), item, named);
  return accounts ? matchAccount(priorItems(row), item.id, bureau, accounts) : { level: null, priorIds: [] };
}

async function loadClientAccounts(reader: BureauHistoryDbReader, clientId: string): Promise<ClientAccounts> {
  const [items, accounts] = await Promise.all([
    reader.select().from(negativeItems).where(eq(negativeItems.clientId, clientId)),
    reader.select().from(creditAccounts).where(eq(creditAccounts.clientId, clientId)),
  ]);
  return { items: items.filter(row => row.clientId === clientId), accounts: accounts.filter(row => row.clientId === clientId) };
}

async function loadNamedRows(reader: BureauHistoryDbReader, clientId: string): Promise<NamedRow[]> {
  const [inquiries, personal] = await Promise.all([
    reader.select().from(inquiryDisputes).where(eq(inquiryDisputes.clientId, clientId)),
    reader.select().from(personalInfoDisputes).where(eq(personalInfoDisputes.clientId, clientId)),
  ]);
  return [
    ...inquiries.map((row): NamedRow => ({
      id: row.id, kind: 'inquiry', creditReportId: row.creditReportId, bureau: row.bureau, value: readableCreditorName(row.creditorName), date: row.inquiryDate,
    })),
    ...personal.map((row): NamedRow => ({
      id: row.id, kind: 'personal_info', creditReportId: row.creditReportId, bureau: row.bureau,
      value: readableDecryptedValue(decryptPersonalInfoDisputeData(row).value), type: row.type,
    })),
  ];
}

const RESULTS = ['verified', 'no_response', 'frivolous', 'updated', 'deleted'] as const;

function earlierDispute(row: DisputeRow, itemIds: string[], bureau: string, outcomes: OutcomeRow[]): EarlierBureauDispute {
  // The result recorded for this dispute at this bureau, then the dispute's own.
  const stored = outcomes
    .filter(outcome => outcome.disputeId === row.id && (!outcome.bureau || outcome.bureau.toLowerCase() === bureau))
    .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0))[0]?.outcome ?? row.outcome;
  const result = RESULTS.find(value => value === stored);
  // Only a missed response is true of every item of a combined letter; any other result names none of them.
  const unattributed = result && result !== 'no_response' && coveredSeveralItems(row);
  const template = snapshotItems(row).find(entry => entry.id !== undefined && itemIds.includes(entry.id))?.bureauTemplate;
  return {
    date: businessDate(row.sentAt!),
    outcome: unattributed ? 'combined_result' : result ?? (row.responseReceivedAt ? 'result_not_recorded' : 'unanswered'),
    deadline: row.responseDeadline ? businessDate(row.responseDeadline) : null,
    trackingNumber: row.trackingNumber?.trim() || null,
    methodOfVerification: template ? template === 'method_of_verification' : row.disputeType === 'method_of_verification',
  };
}

async function loadReportingPeriods(clientId: string, ids: string[], now: Date): Promise<Map<string, ReportingPeriod>> {
  if (ids.length === 0) return new Map();
  const items = await loadEffectiveNegativeItems({ ids }, { includeNotDisputing: true });
  return new Map(items.filter(item => item.clientId === clientId).map((item): [string, ReportingPeriod] => {
    const clock = getObsolescenceClock({
      itemType: item.itemType,
      bureauStatedRemovalDate: item.bureauStatedRemovalDate?.toISOString() ?? null,
      dateOfFirstDelinquency: item.dateOfFirstDelinquency?.toISOString() ?? null,
      dateOfLastActivity: item.dateOfLastActivity?.toISOString() ?? null,
      dateReported: item.dateReported?.toISOString() ?? null,
    });
    if (!clock) return [item.id, { state: 'unknown' }];
    if (clock.confidence === 'date_reported') return [item.id, { state: 'report_date_only' }];
    if (daysUntilExpiration(clock, now) > 0) return [item.id, { state: 'not_ended' }];
    // An end counted from the last activity is an estimate, so no date is stated for it.
    return [item.id, clock.confidence === 'last_activity'
      ? { state: 'ended' }
      : { state: 'ended', endedOn: clock.expiresOn.toISOString().slice(0, 10) }];
  }));
}

async function loadItemNewFacts(clientId: string, itemId: string, bureau: string, chain: DisputeRow[], priorIds: string[]): Promise<{ statements: string[]; evidence: BureauEvidence }> {
  // Evidence can be filed under the id the same account had on an earlier report.
  const facts = await loadNewFacts({ clientId, negativeItemId: itemId, bureau, cited: citedInChain(chain), ...(priorIds.length > 0 ? { priorItemIds: priorIds } : {}) });
  const statements: string[] = [];
  const evidence: BureauEvidence = { packetIds: [], documents: [] };
  for (const fact of facts) {
    if (!fact.evidencePacketId) {
      statements.push(fact.description);
      continue;
    }
    // Evidence is claimed only when every one of its documents goes with the letter.
    const ids = fact.documentIds ?? [];
    const documents = await loadEvidenceDocuments({ id: clientId }, ids);
    if (documents.length !== ids.length) continue;
    statements.push(`New documents I have enclosed: ${factForLetter(fact.description)}.`);
    evidence.packetIds.push(fact.evidencePacketId);
    evidence.documents.push(...documents.map(document => ({
      id: document.id,
      documentType: document.fileType || 'other',
      documentName: DOCUMENT_TYPE_LABELS[document.fileType as keyof typeof DOCUMENT_TYPE_LABELS] || document.fileName,
    })));
  }
  return { statements, evidence };
}

interface ItemHistoryRefs {
  lastDispute?: HistoryDisputeRef;
  uncertainDisputes: HistoryDisputeRef[];
  basis: HistoryBasis;
}

interface PendingRefusal {
  itemId: string;
  missingFact: BureauRefusalFact;
  message: string;
  question?: HistoryQuestion;
}

function historyChangedMessage(itemLabel: string, dates: string[]): string {
  const uniqueDates = [...new Set(dates.map(date => formatCalendarDate(date)))];
  if (uniqueDates.length === 1) {
    return `${itemLabel}'s dispute history changed since you answered. Check the dispute sent on ${uniqueDates[0]} and answer again.`;
  }
  if (uniqueDates.length > 1) {
    return `${itemLabel}'s dispute history changed since you answered. Check the disputes sent on ${uniqueDates.join('; ')} and answer again.`;
  }
  return `${itemLabel}'s dispute history changed since you answered. Review its dispute history and try again.`;
}

export type BureauHistoryDbReader = Pick<typeof db, 'select'>;

export interface MatchedItemHistory {
  certainEntries: Array<{ row: DisputeRow; match: ItemMatch }>;
  uncertainEntries: Array<{ row: DisputeRow; match: ItemMatch }>;
  chain: DisputeRow[];
  priorIds: string[];
  earlier: EarlierBureauDispute[];
  rawPossibleEarlier: EarlierBureauDispute[];
  lastEntry: { row: DisputeRow; match: ItemMatch } | undefined;
  last: EarlierBureauDispute | undefined;
  lastDispute: HistoryDisputeRef | undefined;
  uncertainDisputes: HistoryDisputeRef[];
}

/** The certain earlier disputes a letter was written from, kept with staff's answers so a later change is noticed. */
export interface HistoryBasis {
  disputeIds: string[];
  /** The recorded result of the latest one, before any answer of staff's; null when there is none. */
  lastOutcome: string | null;
}

export function historyBasisOf(matched: Pick<MatchedItemHistory, 'certainEntries' | 'last'>): HistoryBasis {
  const outcome = matched.last?.outcome ?? null;
  return {
    disputeIds: matched.certainEntries.map(entry => entry.row.id),
    // Recording that no response came says what the letter already says of an unanswered dispute.
    lastOutcome: outcome === 'unanswered' ? 'no_response' : outcome,
  };
}

/** True only when the item's certain history is still the one the letter was written from. */
export function isHistoryBasisCurrent(raw: unknown, matched: Pick<MatchedItemHistory, 'certainEntries' | 'last'>): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const { disputeIds, lastOutcome } = raw as Partial<Record<keyof HistoryBasis, unknown>>;
  if (!Array.isArray(disputeIds)) return false;
  const current = historyBasisOf(matched);
  return lastOutcome === current.lastOutcome
    && disputeIds.length === current.disputeIds.length
    && current.disputeIds.every((id, index) => disputeIds[index] === id);
}

export function parseDifferentItemIds(raw: unknown): Set<string> | null {
  if (!raw || typeof raw !== 'object' || !('disputeIds' in raw)) return null;
  const { disputeIds } = raw as { disputeIds?: unknown };
  if (!Array.isArray(disputeIds) || disputeIds.length === 0) return null;
  const trimmed: string[] = [];
  for (const id of disputeIds) {
    if (typeof id !== 'string' || id.trim().length === 0) return null;
    trimmed.push(id.trim());
  }
  return new Set(trimmed);
}

export function parseEarlierResultAnswer(raw: unknown): { disputeId: string; result: (typeof EARLIER_ITEM_RESULTS)[number] } | null {
  if (!raw || typeof raw !== 'object') return null;
  const { disputeId, result } = raw as { disputeId?: unknown; result?: unknown };
  if (typeof disputeId !== 'string' || disputeId.trim().length === 0) return null;
  if (typeof result !== 'string' || !EARLIER_ITEM_RESULTS.includes(result as (typeof EARLIER_ITEM_RESULTS)[number])) return null;
  return { disputeId: disputeId.trim(), result: result as (typeof EARLIER_ITEM_RESULTS)[number] };
}

/** True only when the answer names the last certain earlier dispute and that dispute is still `combined_result`. */
export function isEarlierResultAnswerCurrent(
  raw: unknown,
  matched: Pick<MatchedItemHistory, 'lastEntry' | 'last'>,
): { current: true; result: (typeof EARLIER_ITEM_RESULTS)[number] } | { current: false } {
  const answered = parseEarlierResultAnswer(raw);
  if (
    answered !== null
    && matched.lastEntry !== undefined
    && matched.last?.outcome === 'combined_result'
    && answered.disputeId === matched.lastEntry.row.id
  ) {
    return { current: true, result: answered.result };
  }
  return { current: false };
}

/** True only when the answer's dispute ids match the current uncertain matches exactly. */
export function isDifferentItemAnswerCurrent(
  raw: unknown,
  matched: Pick<MatchedItemHistory, 'uncertainDisputes'>,
): { current: true } | { current: false; answeredIds: Set<string> | null } {
  const answeredIds = parseDifferentItemIds(raw);
  const currentUncertainIds = new Set(matched.uncertainDisputes.map(entry => entry.id));
  const exactMatch = answeredIds !== null
    && currentUncertainIds.size > 0
    && answeredIds.size === currentUncertainIds.size
    && [...answeredIds].every(id => currentUncertainIds.has(id));
  return exactMatch ? { current: true } : { current: false, answeredIds };
}

/**
 * Loads the client's current sent bureau disputes for one bureau and matches each item using the
 * shared generate-time and send-time matching rules. Pass `excludeDisputeIds` so a draft being
 * sent (and sibling drafts sent in the same action) never count as newer history.
 */
export async function loadBureauHistoryMatches(
  reader: BureauHistoryDbReader,
  input: {
    clientId: string;
    bureau: string;
    items: BureauFactsItem[];
    excludeDisputeIds?: ReadonlySet<string>;
  },
): Promise<Record<string, MatchedItemHistory>> {
  const bureau = input.bureau.trim().toLowerCase();
  const sent = await reader.select().from(disputes)
    .where(and(eq(disputes.clientId, input.clientId), isNotNull(disputes.sentAt)));
  const history = sent
    .filter(row => row.clientId === input.clientId && row.sentAt
      && row.bureau.toLowerCase() === bureau && isBureauDispute(row)
      && !input.excludeDisputeIds?.has(row.id))
    // Same-moment sends (a day entered by hand is stored as noon) still need one agreed latest dispute.
    .sort((a, b) => a.sentAt!.getTime() - b.sentAt!.getTime()
      || (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0)
      || a.id.localeCompare(b.id));
  const outcomes = history.length > 0
    ? await reader.select().from(disputeOutcomes).where(inArray(disputeOutcomes.disputeId, history.map(row => row.id)))
    : [];

  const needsAccounts = history.some(row => input.items.some(item => item.kind === 'tradeline' && !covers(row, item)));
  const accounts = needsAccounts ? await loadClientAccounts(reader, input.clientId) : null;
  const needsNamed = history.some(row => input.items.some(item => (item.kind === 'inquiry' || item.kind === 'personal_info') && !covers(row, item)));
  const named = needsNamed ? await loadNamedRows(reader, input.clientId) : [];

  const matchedByItem: Record<string, MatchedItemHistory> = {};
  for (const item of input.items) {
    const matches = history.map(row => ({ row, match: matchDispute(row, item, bureau, accounts, named) }));
    const certainEntries = matches.filter(entry => entry.match.level === 'certain');
    const uncertainEntries = matches.filter(entry => entry.match.level === 'uncertain');
    const chain = certainEntries.map(entry => entry.row);
    const priorIds = [...new Set(certainEntries.flatMap(entry => entry.match.priorIds))];
    const earlier = chain.map(row => earlierDispute(row, [item.id, ...priorIds], bureau, outcomes));
    const rawPossibleEarlier = uncertainEntries.map(entry => earlierDispute(entry.row, [item.id], bureau, outcomes));
    const uncertainDisputes: HistoryDisputeRef[] = uncertainEntries.map((entry, index) => ({
      id: entry.row.id,
      sentDate: rawPossibleEarlier[index].date,
    }));
    const lastEntry = certainEntries.at(-1);
    const last = earlier.at(-1);
    const lastDispute: HistoryDisputeRef | undefined = lastEntry && last
      ? { id: lastEntry.row.id, sentDate: last.date }
      : undefined;
    matchedByItem[item.id] = {
      certainEntries,
      uncertainEntries,
      chain,
      priorIds,
      earlier,
      rawPossibleEarlier,
      lastEntry,
      last,
      lastDispute,
      uncertainDisputes,
    };
  }
  return matchedByItem;
}

function mergeRefusalQuestions(refusals: PendingRefusal[]): HistoryQuestion[] {
  const byKey = new Map<string, HistoryQuestion>();
  for (const refusal of refusals) {
    if (!refusal.question) continue;
    const key = `${refusal.question.itemId}:${refusal.question.bureau}:${refusal.question.kind}`;
    const existing = byKey.get(key);
    if (!existing || (refusal.question.historyChanged && !existing.historyChanged)) {
      byKey.set(key, refusal.question);
    }
  }
  return [...byKey.values()];
}

async function loadBureauLetterFactsInternal(input: LoadBureauLetterFactsInput): Promise<{
  bureau: string;
  facts: Record<string, BureauLetterFacts>;
  evidence: Record<string, BureauEvidence>;
  historyRefs: Record<string, ItemHistoryRefs>;
  staleRefusals: PendingRefusal[];
}> {
  const bureau = input.bureau.trim().toLowerCase();
  const today = businessDate(input.now);
  const matchedByItem = await loadBureauHistoryMatches(db, {
    clientId: input.clientId,
    bureau,
    items: input.items,
  });
  const periods = await loadReportingPeriods(input.clientId, input.items.filter(item => item.kind === 'tradeline').map(item => item.id), input.now);

  const facts: Record<string, BureauLetterFacts> = {};
  const evidence: Record<string, BureauEvidence> = {};
  const historyRefs: Record<string, ItemHistoryRefs> = {};
  const staleRefusals: PendingRefusal[] = [];

  for (const item of input.items) {
    const matched = matchedByItem[item.id];
    const staff = input.staffFacts?.[item.id] ?? {};
    const { chain, priorIds, earlier, rawPossibleEarlier, last, lastDispute, uncertainDisputes } = matched;
    historyRefs[item.id] = { lastDispute, uncertainDisputes, basis: historyBasisOf(matched) };

    const obsoleteChosen = (input.reasonCodesByItem && Object.hasOwn(input.reasonCodesByItem, item.id) ? input.reasonCodesByItem[item.id] : input.reasonCodes).includes('obsolete');
    const reportingPeriod = periods.get(item.id);
    const findings = input.findingsByItem?.[item.id] ?? [];

    // Validate differentItem against the current uncertain matches: every uncertain match must be named, and nothing else.
    let possibleEarlier = rawPossibleEarlier;
    if (staff.differentItem !== undefined) {
      const check = isDifferentItemAnswerCurrent(staff.differentItem, matched);
      if (check.current) {
        possibleEarlier = [];
      } else {
        const uncovered = uncertainDisputes.filter(entry => !check.answeredIds?.has(entry.id));
        const citedDates = (uncovered.length > 0 ? uncovered : uncertainDisputes).map(entry => entry.sentDate);
        const rawChoice = chooseBureauLetterTemplate({
          today,
          earlier,
          possibleEarlier: rawPossibleEarlier,
          round: input.round,
          requestedType: input.requestedDisputeType ?? undefined,
          newFacts: [],
          staff,
          reportingPeriod,
          obsoleteChosen,
          findings,
        }, item.label);
        const stillNeedsDifferentItem = 'missingFact' in rawChoice && rawChoice.questionKind === 'different_item';
        const answerableDisputes = stillNeedsDifferentItem && uncertainDisputes.length <= MAX_HISTORY_QUESTION_DISPUTE_IDS
          ? uncertainDisputes
          : [];
        staleRefusals.push({
          itemId: item.id,
          missingFact: stillNeedsDifferentItem ? rawChoice.missingFact : 'response result',
          message: historyChangedMessage(item.label, citedDates),
          question: {
            itemId: item.id,
            bureau,
            kind: 'different_item',
            disputes: answerableDisputes,
            historyChanged: true,
          },
        });
      }
    }

    // Validate earlierResult against the LAST earlier dispute: its id must match and it must still be a combined result.
    if (staff.earlierResult !== undefined) {
      const check = isEarlierResultAnswerCurrent(staff.earlierResult, matched);
      if (check.current && last) {
        last.outcome = check.result;
      } else {
        staleRefusals.push({
          itemId: item.id,
          missingFact: 'response result',
          message: historyChangedMessage(item.label, last ? [last.date] : []),
          question: {
            itemId: item.id,
            bureau,
            kind: 'earlier_result',
            disputes: last?.outcome === 'combined_result' && lastDispute ? [lastDispute] : [],
            historyChanged: true,
          },
        });
      }
    }

    let newFacts: string[] = [];
    if (item.kind === 'tradeline' && earlier.at(-1)?.outcome === 'verified') {
      const loaded = await loadItemNewFacts(input.clientId, item.id, bureau, chain, priorIds);
      newFacts = loaded.statements;
      evidence[item.id] = loaded.evidence;
    }
    facts[item.id] = {
      today,
      earlier,
      possibleEarlier,
      round: input.round,
      requestedType: input.requestedDisputeType ?? undefined,
      newFacts,
      staff,
      reportingPeriod,
      obsoleteChosen,
      findings,
    };
  }
  return { bureau, facts, evidence, historyRefs, staleRefusals };
}

export async function loadBureauLetterFacts(input: LoadBureauLetterFactsInput): Promise<{
  facts: Record<string, BureauLetterFacts>;
  evidence: Record<string, BureauEvidence>;
}> {
  const { facts, evidence, staleRefusals } = await loadBureauLetterFactsInternal(input);
  if (staleRefusals.length > 0) {
    throw new BureauTemplateRefusedError(
      staleRefusals[0].missingFact,
      staleRefusals.map(refusal => refusal.message).join(' '),
      mergeRefusalQuestions(staleRefusals),
    );
  }
  return { facts, evidence };
}

export interface PreparedBureauLetter {
  facts: Record<string, BureauLetterFacts>;
  templates: Record<string, BureauLetterTemplate>;
  /** Saved with a letter that carries staff's history answers. */
  historyBasis: Record<string, HistoryBasis>;
  warnings: string[];
  /** True when any item's letter is more than a first dispute: the template writes it. */
  followUp: boolean;
  /** The documents and packets behind the new facts of new-evidence items: the letter encloses them. */
  enclosures: Array<{ documentType: string; documentName: string }>;
  documentIds: string[];
  evidencePacketIds: string[];
}

/** Loads the facts and picks each item's template, or throws `BureauTemplateRefusedError` before anything is written. */
export async function prepareBureauLetter(input: LoadBureauLetterFactsInput): Promise<PreparedBureauLetter> {
  const { bureau, facts, evidence, historyRefs, staleRefusals } = await loadBureauLetterFactsInternal(input);
  const prepared: PreparedBureauLetter = { facts, templates: {}, historyBasis: {}, warnings: [], followUp: false, enclosures: [], documentIds: [], evidencePacketIds: [] };
  const templateRefusals: PendingRefusal[] = [];

  for (const item of input.items) {
    const choice = chooseBureauLetterTemplate(facts[item.id], item.label);
    if ('missingFact' in choice) {
      const alreadyStale = choice.questionKind
        ? staleRefusals.some(refusal => refusal.itemId === item.id && refusal.question?.kind === choice.questionKind)
        : false;
      if (!alreadyStale) {
        const refs = historyRefs[item.id];
        const tooManyUncertain = choice.questionKind === 'different_item'
          && Boolean(refs && refs.uncertainDisputes.length > MAX_HISTORY_QUESTION_DISPUTE_IDS);
        const question: HistoryQuestion | undefined = choice.questionKind === 'earlier_result' && refs?.lastDispute
          ? { itemId: item.id, bureau, kind: 'earlier_result', disputes: [refs.lastDispute] }
          : choice.questionKind === 'different_item' && refs && refs.uncertainDisputes.length > 0 && !tooManyUncertain
            ? { itemId: item.id, bureau, kind: 'different_item', disputes: refs.uncertainDisputes }
            : undefined;
        const message = tooManyUncertain
          ? `Too many earlier disputes (${refs!.uncertainDisputes.length}) may be about ${item.label}. Record responses on those earlier disputes before sending another.`
          : choice.message;
        templateRefusals.push({ itemId: item.id, missingFact: choice.missingFact, message, question });
      }
      continue;
    }
    prepared.templates[item.id] = choice.template;
    prepared.historyBasis[item.id] = historyRefs[item.id].basis;
    if (choice.warning) prepared.warnings.push(choice.warning);
    prepared.followUp ||= isBureauFollowUp(facts[item.id]);
    if (choice.template !== 'new_evidence') continue;
    for (const document of evidence[item.id]?.documents ?? []) {
      if (prepared.documentIds.includes(document.id)) continue;
      prepared.documentIds.push(document.id);
      prepared.enclosures.push({ documentType: document.documentType, documentName: document.documentName });
    }
    prepared.evidencePacketIds.push(...(evidence[item.id]?.packetIds ?? []));
  }

  const allRefusals = [...staleRefusals, ...templateRefusals];
  if (allRefusals.length > 0) {
    throw new BureauTemplateRefusedError(
      allRefusals[0].missingFact,
      allRefusals.map(refusal => refusal.message).join(' '),
      mergeRefusalQuestions(allRefusals),
    );
  }
  return prepared;
}
