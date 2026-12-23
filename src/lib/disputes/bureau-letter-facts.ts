/**
 * The recorded facts behind a bureau letter, read from the database: earlier sent bureau disputes of each item, new
 * facts after a verified result, and the reporting period. The browser supplies only the wrong field and the
 * frivolous-notice reason, which are passed through per item.
 */
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { db } from '@/db/client';
import { disputeOutcomes, disputes } from '@/db/schema';
import {
  chooseBureauLetterTemplate,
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
import { isCompanyDispute } from '@/lib/dispute-policy-decision';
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
  excludeDisputeId?: string | null;
  requestedDisputeType?: string | null;
  /** The codes staff or the automation chose, without those added from findings. */
  reasonCodes: string[];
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

function snapshotItems(row: DisputeRow): Array<{ id?: string; kind?: string; bureauTemplate?: string }> {
  const items = parseJson(row.letterContextSnapshot)?.items;
  return Array.isArray(items) ? items.filter(item => item && typeof item === 'object') : [];
}

function covers(row: DisputeRow, item: BureauFactsItem): boolean {
  if (item.kind === 'tradeline' && row.negativeItemId === item.id) return true;
  if ((row.itemKind ?? 'tradeline') === item.kind && row.itemId === item.id) return true;
  return snapshotItems(row).some(entry => entry.id === item.id && (!entry.kind || entry.kind === item.kind));
}

/** A dispute sent to this bureau: never a company letter or a CFPB complaint. */
function isBureauDispute(row: DisputeRow): boolean {
  if (isCompanyDispute(row) || row.escalationPath === 'cfpb') return false;
  return parseJson(row.policyDecision)?.targetRecipient !== 'cfpb';
}

const RESULTS = ['verified', 'no_response', 'frivolous', 'updated', 'deleted'] as const;

function earlierDispute(row: DisputeRow, item: BureauFactsItem, bureau: string, outcomes: OutcomeRow[]): EarlierBureauDispute {
  // The result recorded for this dispute at this bureau, then the dispute's own.
  const recorded = outcomes
    .filter(outcome => outcome.disputeId === row.id && (!outcome.bureau || outcome.bureau.toLowerCase() === bureau))
    .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0))[0]?.outcome ?? row.outcome;
  const result = RESULTS.find(value => value === recorded);
  const template = snapshotItems(row).find(entry => entry.id === item.id)?.bureauTemplate;
  return {
    date: businessDate(row.sentAt!),
    outcome: result ?? (row.responseReceivedAt ? 'result_not_recorded' : 'unanswered'),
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
    return [item.id, daysUntilExpiration(clock, now) <= 0
      ? { state: 'ended', endedOn: clock.expiresOn.toISOString().slice(0, 10) }
      : { state: 'not_ended' }];
  }));
}

async function loadItemNewFacts(clientId: string, itemId: string, bureau: string, chain: DisputeRow[]): Promise<{ statements: string[]; evidence: BureauEvidence }> {
  const facts = await loadNewFacts({ clientId, negativeItemId: itemId, bureau, cited: citedInChain(chain) });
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
    .filter(row => row.clientId === input.clientId && row.sentAt && row.id !== input.excludeDisputeId
      && row.bureau.toLowerCase() === bureau && isBureauDispute(row))
    .sort((a, b) => a.sentAt!.getTime() - b.sentAt!.getTime());
  const outcomes = history.length > 0
    ? await db.select().from(disputeOutcomes).where(inArray(disputeOutcomes.disputeId, history.map(row => row.id)))
    : [];
  const periods = await loadReportingPeriods(input.clientId, input.items.filter(item => item.kind === 'tradeline').map(item => item.id), input.now);

  const facts: Record<string, BureauLetterFacts> = {};
  const evidence: Record<string, BureauEvidence> = {};
  for (const item of input.items) {
    const chain = history.filter(row => covers(row, item));
    const earlier = chain.map(row => earlierDispute(row, item, bureau, outcomes));
    let newFacts: string[] = [];
    if (item.kind === 'tradeline' && earlier.at(-1)?.outcome === 'verified') {
      const loaded = await loadItemNewFacts(input.clientId, item.id, bureau, chain);
      newFacts = loaded.statements;
      evidence[item.id] = loaded.evidence;
    }
    facts[item.id] = {
      today: businessDate(input.now),
      earlier,
      requestedType: input.requestedDisputeType ?? undefined,
      newFacts,
      staff: input.staffFacts?.[item.id] ?? {},
      reportingPeriod: periods.get(item.id),
      obsoleteChosen: input.reasonCodes.includes('obsolete'),
      findings: input.findingsByItem?.[item.id] ?? [],
    };
  }
  return { facts, evidence };
}

export interface PreparedBureauLetter {
  facts: Record<string, BureauLetterFacts>;
  templates: Record<string, BureauLetterTemplate>;
  warnings: string[];
  /** The documents and packets behind the new facts of new-evidence items: the letter encloses them. */
  enclosures: Array<{ documentType: string; documentName: string }>;
  documentIds: string[];
  evidencePacketIds: string[];
}

/** Loads the facts and picks each item's template, or throws `BureauTemplateRefusedError` before anything is written. */
export async function prepareBureauLetter(input: LoadBureauLetterFactsInput): Promise<PreparedBureauLetter> {
  const { facts, evidence } = await loadBureauLetterFacts(input);
  const prepared: PreparedBureauLetter = { facts, templates: {}, warnings: [], enclosures: [], documentIds: [], evidencePacketIds: [] };
  for (const item of input.items) {
    const choice = chooseBureauLetterTemplate(facts[item.id], item.label);
    if ('missingFact' in choice) throw new BureauTemplateRefusedError(choice.missingFact, choice.message);
    prepared.templates[item.id] = choice.template;
    if (choice.warning) prepared.warnings.push(choice.warning);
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
