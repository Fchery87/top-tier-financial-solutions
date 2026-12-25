/**
 * The recorded facts behind a bureau letter, read from the database: earlier sent bureau disputes of each item, new
 * facts after a verified result, and the reporting period. The browser supplies only the wrong field and the
 * frivolous-notice reason, which are passed through per item.
 */
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditAccounts, disputeOutcomes, disputes, inquiryDisputes, negativeItems, personalInfoDisputes } from '@/db/schema';
import { decryptPersonalInfoDisputeData, decryptSnapshotItem, readableCreditorName, readableDecryptedValue } from '@/lib/db-encryption';
import { matchAccount, matchNamedItem, type ClientAccounts, type ItemMatch, type NamedRow, type PriorItem } from '@/lib/disputes/earlier-dispute-match';
import {
  chooseBureauLetterTemplate,
  isBureauFollowUp,
  BureauTemplateRefusedError,
  type BureauItemKind,
  type BureauLetterFacts,
  type BureauLetterTemplate,
  type EarlierBureauDispute,
  type ReportingPeriod,
  type StaffItemFacts,
} from '@/lib/bureau-letter-templates';
import { loadEvidenceDocuments } from '@/lib/client-documents/evidence';
import { factForLetter } from '@/lib/dispute-automation';
import { DOCUMENT_TYPE_LABELS } from '@/lib/dispute-evidence';
import { isBureauDispute } from '@/lib/dispute-policy-decision';
import { getObsolescenceClock, daysUntilExpiration } from '@/lib/fcra-clock';
import { businessDate } from '@/lib/letter-rendering/letter-dates';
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
      accountNumber: row.accountNumber ?? undefined,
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

async function loadClientAccounts(clientId: string): Promise<ClientAccounts> {
  const [items, accounts] = await Promise.all([
    db.select().from(negativeItems).where(eq(negativeItems.clientId, clientId)),
    db.select().from(creditAccounts).where(eq(creditAccounts.clientId, clientId)),
  ]);
  return { items: items.filter(row => row.clientId === clientId), accounts: accounts.filter(row => row.clientId === clientId) };
}

async function loadNamedRows(clientId: string): Promise<NamedRow[]> {
  const [inquiries, personal] = await Promise.all([
    db.select().from(inquiryDisputes).where(eq(inquiryDisputes.clientId, clientId)),
    db.select().from(personalInfoDisputes).where(eq(personalInfoDisputes.clientId, clientId)),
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

export async function loadBureauLetterFacts(input: LoadBureauLetterFactsInput): Promise<{
  facts: Record<string, BureauLetterFacts>;
  evidence: Record<string, BureauEvidence>;
}> {
  const bureau = input.bureau.trim().toLowerCase();
  const sent = await db.select().from(disputes)
    .where(and(eq(disputes.clientId, input.clientId), isNotNull(disputes.sentAt)));
  const history = sent
    .filter(row => row.clientId === input.clientId && row.sentAt
      && row.bureau.toLowerCase() === bureau && isBureauDispute(row))
    .sort((a, b) => a.sentAt!.getTime() - b.sentAt!.getTime());
  const outcomes = history.length > 0
    ? await db.select().from(disputeOutcomes).where(inArray(disputeOutcomes.disputeId, history.map(row => row.id)))
    : [];
  const periods = await loadReportingPeriods(input.clientId, input.items.filter(item => item.kind === 'tradeline').map(item => item.id), input.now);

  const needsAccounts = history.some(row => input.items.some(item => item.kind === 'tradeline' && !covers(row, item)));
  const accounts = needsAccounts ? await loadClientAccounts(input.clientId) : null;
  const needsNamed = history.some(row => input.items.some(item => (item.kind === 'inquiry' || item.kind === 'personal_info') && !covers(row, item)));
  const named = needsNamed ? await loadNamedRows(input.clientId) : [];

  const facts: Record<string, BureauLetterFacts> = {};
  const evidence: Record<string, BureauEvidence> = {};
  for (const item of input.items) {
    const matches = history.map(row => ({ row, match: matchDispute(row, item, bureau, accounts, named) }));
    const staff = input.staffFacts?.[item.id] ?? {};
    const chain = matches.filter(entry => entry.match.level === 'certain').map(entry => entry.row);
    // Staff checked the possible matches and said they are about another item.
    const possibleEarlier = staff.differentItem ? [] : matches.filter(entry => entry.match.level === 'uncertain')
      .map(entry => earlierDispute(entry.row, [item.id], bureau, outcomes));
    const priorIds = [...new Set(matches.filter(entry => entry.match.level === 'certain').flatMap(entry => entry.match.priorIds))];
    const earlier = chain.map(row => earlierDispute(row, [item.id, ...priorIds], bureau, outcomes));
    // One result was recorded for several items: staff read this item's own from the bureau's response.
    const last = earlier.at(-1);
    if (last?.outcome === 'combined_result' && staff.earlierResult) last.outcome = staff.earlierResult;
    let newFacts: string[] = [];
    if (item.kind === 'tradeline' && earlier.at(-1)?.outcome === 'verified') {
      const loaded = await loadItemNewFacts(input.clientId, item.id, bureau, chain, priorIds);
      newFacts = loaded.statements;
      evidence[item.id] = loaded.evidence;
    }
    facts[item.id] = {
      today: businessDate(input.now),
      earlier,
      possibleEarlier,
      round: input.round,
      requestedType: input.requestedDisputeType ?? undefined,
      newFacts,
      staff,
      reportingPeriod: periods.get(item.id),
      obsoleteChosen: (input.reasonCodesByItem && Object.hasOwn(input.reasonCodesByItem, item.id) ? input.reasonCodesByItem[item.id] : input.reasonCodes).includes('obsolete'),
      findings: input.findingsByItem?.[item.id] ?? [],
    };
  }
  return { facts, evidence };
}

export interface PreparedBureauLetter {
  facts: Record<string, BureauLetterFacts>;
  templates: Record<string, BureauLetterTemplate>;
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
  const { facts, evidence } = await loadBureauLetterFacts(input);
  const prepared: PreparedBureauLetter = { facts, templates: {}, warnings: [], followUp: false, enclosures: [], documentIds: [], evidencePacketIds: [] };
  for (const item of input.items) {
    const choice = chooseBureauLetterTemplate(facts[item.id], item.label);
    if ('missingFact' in choice) throw new BureauTemplateRefusedError(choice.missingFact, choice.message);
    prepared.templates[item.id] = choice.template;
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
  return prepared;
}
