/**
 * Send-time freshness check for bureau drafts that carry staff history answers (`earlierResult` or `differentItem`).
 * A draft is a point-in-time copy: before it leaves draft (marked ready, mailed, or sent), its stored history
 * answers are re-checked against the client's current sent bureau history using the same matching rules as
 * `bureau-letter-facts.ts`. Drafts with no history answers run zero extra queries.
 */
import type { BureauItemKind } from '@/lib/bureau-letter-templates';
import { DECRYPTION_FAILED, decryptDisputeData, decryptSnapshotItem, readableCreditorName } from '@/lib/db-encryption';
import { isBureauDispute } from '@/lib/dispute-policy-decision';
import {
  isDifferentItemAnswerCurrent,
  isEarlierResultAnswerCurrent,
  isHistoryBasisCurrent,
  loadBureauHistoryMatches,
  parseDifferentItemIds,
  parseEarlierResultAnswer,
  type BureauFactsItem,
  type BureauHistoryDbReader,
} from '@/lib/disputes/bureau-letter-facts';

export const STALE_HISTORY_ANSWER_CODE = 'STALE_HISTORY_ANSWER';
export const STALE_HISTORY_ANSWER_MESSAGE =
  'The dispute history this letter relies on has changed since it was written. Check the latest dispute of this item: record its response if one arrived, or wait for its deadline. Then generate the letter again.';
export const UNREADABLE_LETTER_SNAPSHOT_CODE = 'LETTER_OR_RECIPIENT_UNAVAILABLE';
export const UNREADABLE_LETTER_SNAPSHOT_MESSAGE =
  "This letter's saved context could not be read. Generate the letter again before sending it.";

export class StaleHistoryAnswerError extends Error {
  readonly code = STALE_HISTORY_ANSWER_CODE;
  constructor(readonly disputeIds: string[], message = STALE_HISTORY_ANSWER_MESSAGE) {
    super(message);
    this.name = 'StaleHistoryAnswerError';
  }
}

export class UnreadableLetterSnapshotError extends Error {
  readonly code = UNREADABLE_LETTER_SNAPSHOT_CODE;
  constructor(readonly disputeIds: string[], message = UNREADABLE_LETTER_SNAPSHOT_MESSAGE) {
    super(message);
    this.name = 'UnreadableLetterSnapshotError';
  }
}

export interface DraftHistoryRow {
  id: string;
  clientId: string;
  bureau?: string | null;
  escalationPath?: string | null;
  disputeType?: string | null;
  methodology?: string | null;
  policyDecision?: string | null;
  negativeItemId?: string | null;
  itemKind?: string | null;
  itemId?: string | null;
  creditorName?: string | null;
  letterContextSnapshot?: string | null;
}

export interface DraftHistoryIssue {
  disputeId: string;
  kind: 'stale' | 'unreadable';
}

interface StoredHistoryAnswer {
  item: BureauFactsItem | null;
  earlierResult?: unknown;
  differentItem?: unknown;
  /** The certain history the letter was written from (`HistoryBasis`). */
  historyBasis?: unknown;
}

type SnapshotExtraction =
  | { kind: 'none' }
  | { kind: 'unreadable' }
  | { kind: 'answers'; answers: StoredHistoryAnswer[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeKind(kind: unknown): BureauItemKind {
  if (kind === 'personal' || kind === 'personal_info') return 'personal_info';
  if (kind === 'inquiry' || kind === 'secondary_bureau') return kind;
  return 'tradeline';
}

function decodeFacts(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const decrypted = decryptDisputeData({ disputedFields: raw }).disputedFields;
  if (typeof decrypted !== 'string' || !decrypted.trim() || decrypted === DECRYPTION_FAILED) return null;
  try {
    const parsed: unknown = JSON.parse(decrypted);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractAnswerFields(facts: Record<string, unknown>): {
  hasEarlierResult: boolean;
  earlierResult: unknown;
  hasDifferentItem: boolean;
  differentItem: unknown;
} {
  const nestedStaff = isRecord(facts.staff) ? facts.staff : null;
  const earlierResult = facts.earlierResult !== undefined ? facts.earlierResult : nestedStaff?.earlierResult;
  const differentItem = facts.differentItem !== undefined ? facts.differentItem : nestedStaff?.differentItem;
  const hasEarlierResult = earlierResult !== undefined && earlierResult !== null;
  const hasDifferentItem = differentItem !== undefined && differentItem !== null && differentItem !== false;
  return { hasEarlierResult, earlierResult, hasDifferentItem, differentItem };
}

function fallbackItemForRow(row: DraftHistoryRow): BureauFactsItem | null {
  const id = row.negativeItemId ?? row.itemId;
  if (!id) return null;
  const name = row.creditorName ? readableCreditorName(row.creditorName) ?? undefined : undefined;
  return {
    id,
    kind: normalizeKind(row.itemKind),
    label: name ?? '',
    name,
  };
}

function snapshotItemToFactsItem(entry: Record<string, unknown>, row: DraftHistoryRow): BureauFactsItem | null {
  const id = typeof entry.id === 'string' && entry.id.trim()
    ? entry.id.trim()
    : (row.negativeItemId ?? row.itemId ?? null);
  if (!id) return null;
  const name = typeof entry.creditorName === 'string' && entry.creditorName.trim()
    ? entry.creditorName
    : (row.creditorName ? readableCreditorName(row.creditorName) ?? undefined : undefined);
  const itemType = typeof entry.itemType === 'string' && entry.itemType.trim() ? entry.itemType : undefined;
  return {
    id,
    kind: normalizeKind(entry.kind ?? row.itemKind),
    label: name ?? '',
    name,
    itemType,
  };
}

function extractDraftHistoryAnswers(row: DraftHistoryRow): SnapshotExtraction {
  if (row.letterContextSnapshot == null || row.letterContextSnapshot === '') {
    return { kind: 'none' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.letterContextSnapshot);
  } catch {
    return { kind: 'unreadable' };
  }
  if (!isRecord(parsed)) return { kind: 'unreadable' };

  const answers: StoredHistoryAnswer[] = [];
  const rawItems = parsed.items;
  if (rawItems !== undefined && !Array.isArray(rawItems)) return { kind: 'unreadable' };
  const snapshotItems: Array<{ item: BureauFactsItem | null; nameUnreadable: boolean }> = [];
  if (Array.isArray(rawItems)) {
    for (const stored of rawItems) {
      if (!isRecord(stored)) return { kind: 'unreadable' };
      // The snapshot keeps names encrypted; history is matched on the readable name, as when the letter was written.
      const entry = decryptSnapshotItem(stored);
      const nameUnreadable = entry.creditorName === DECRYPTION_FAILED;
      const item = snapshotItemToFactsItem(nameUnreadable ? { ...entry, creditorName: undefined } : entry, row);
      snapshotItems.push({ item, nameUnreadable });
      if (entry.bureauTemplateFacts !== undefined && entry.bureauTemplateFacts !== null) {
        const decoded = decodeFacts(entry.bureauTemplateFacts);
        if (!decoded) return { kind: 'unreadable' };
        const extracted = extractAnswerFields(decoded);
        if (extracted.hasEarlierResult || extracted.hasDifferentItem) {
          // Only an item that carries an answer has to be matched, so only then does an unreadable name matter.
          if (nameUnreadable) return { kind: 'unreadable' };
          answers.push({
            item,
            ...(extracted.hasEarlierResult ? { earlierResult: extracted.earlierResult } : {}),
            ...(extracted.hasDifferentItem ? { differentItem: extracted.differentItem } : {}),
            historyBasis: decoded.historyBasis,
          });
        }
      }
    }
  }

  if (parsed.bureauTemplateFacts !== undefined && parsed.bureauTemplateFacts !== null) {
    const decoded = decodeFacts(parsed.bureauTemplateFacts);
    if (!decoded) return { kind: 'unreadable' };

    const extracted = extractAnswerFields(decoded);
    if (extracted.hasEarlierResult || extracted.hasDifferentItem) {
      if (snapshotItems.some(entry => entry.nameUnreadable)) return { kind: 'unreadable' };
      const targetItems = snapshotItems.length > 0
        ? snapshotItems.map(entry => entry.item)
        : [fallbackItemForRow(row)];
      for (const item of targetItems) {
        answers.push({
          item,
          ...(extracted.hasEarlierResult ? { earlierResult: extracted.earlierResult } : {}),
          ...(extracted.hasDifferentItem ? { differentItem: extracted.differentItem } : {}),
        });
      }
    }

    if (isRecord(decoded.items)) {
      for (const [itemId, itemFacts] of Object.entries(decoded.items)) {
        if (itemFacts === undefined || itemFacts === null) continue;
        const decodedItem = decodeFacts(itemFacts);
        if (!decodedItem) return { kind: 'unreadable' };
        const itemExtracted = extractAnswerFields(decodedItem);
        if (itemExtracted.hasEarlierResult || itemExtracted.hasDifferentItem) {
          const matched = snapshotItems.find(entry => entry.item?.id === itemId);
          if (matched?.nameUnreadable) return { kind: 'unreadable' };
          const item: BureauFactsItem = matched?.item ?? {
            id: itemId,
            kind: normalizeKind(row.itemKind),
            label: '',
          };
          answers.push({
            item,
            ...(itemExtracted.hasEarlierResult ? { earlierResult: itemExtracted.earlierResult } : {}),
            ...(itemExtracted.hasDifferentItem ? { differentItem: itemExtracted.differentItem } : {}),
          });
        }
      }
    }
  }

  return answers.length > 0 ? { kind: 'answers', answers } : { kind: 'none' };
}

/**
 * Checks every bureau draft in `rows` whose `letter_context_snapshot` contains staff history answers
 * against the client's current sent bureau history. Drafts without history answers run zero DB queries.
 */
export async function checkDraftHistoryAnswers(
  reader: BureauHistoryDbReader,
  rows: readonly DraftHistoryRow[],
): Promise<DraftHistoryIssue[]> {
  if (rows.length === 0) return [];

  const issues: DraftHistoryIssue[] = [];
  const pendingByGroup = new Map<string, {
    clientId: string;
    bureau: string;
    drafts: Array<{ row: DraftHistoryRow; answers: StoredHistoryAnswer[] }>;
  }>();

  for (const row of rows) {
    if (!isBureauDispute(row)) continue;
    const extraction = extractDraftHistoryAnswers(row);
    if (extraction.kind === 'none') continue;
    if (extraction.kind === 'unreadable') {
      issues.push({ disputeId: row.id, kind: 'unreadable' });
      continue;
    }

    const bureau = row.bureau?.trim().toLowerCase() ?? '';
    const hasUnverifiableAnswer = !bureau || extraction.answers.some(answer =>
      !answer.item
      || (answer.earlierResult !== undefined && parseEarlierResultAnswer(answer.earlierResult) === null)
      || (answer.differentItem !== undefined && parseDifferentItemIds(answer.differentItem) === null),
    );
    if (hasUnverifiableAnswer) {
      issues.push({ disputeId: row.id, kind: 'stale' });
      continue;
    }

    const groupKey = `${row.clientId}:${bureau}`;
    const existing = pendingByGroup.get(groupKey);
    if (existing) {
      existing.drafts.push({ row, answers: extraction.answers });
    } else {
      pendingByGroup.set(groupKey, { clientId: row.clientId, bureau, drafts: [{ row, answers: extraction.answers }] });
    }
  }

  if (pendingByGroup.size === 0) return issues;

  const excludeDisputeIds = new Set(rows.map(row => row.id));
  for (const group of pendingByGroup.values()) {
    const uniqueItems = new Map<string, BureauFactsItem>();
    for (const draft of group.drafts) {
      for (const answer of draft.answers) {
        if (answer.item && !uniqueItems.has(answer.item.id)) {
          uniqueItems.set(answer.item.id, answer.item);
        }
      }
    }
    const matchedByItem = await loadBureauHistoryMatches(reader, {
      clientId: group.clientId,
      bureau: group.bureau,
      items: [...uniqueItems.values()],
      excludeDisputeIds,
    });

    for (const draft of group.drafts) {
      const stale = draft.answers.some((answer) => {
        if (!answer.item) return true;
        const matched = matchedByItem[answer.item.id];
        if (!matched) return true;
        if (answer.earlierResult !== undefined && !isEarlierResultAnswerCurrent(answer.earlierResult, matched).current) {
          return true;
        }
        if (answer.differentItem !== undefined && !isDifferentItemAnswerCurrent(answer.differentItem, matched).current) {
          return true;
        }
        // The answer can still hold while the history it left standing has changed: a dispute known to be about this
        // item was sent, or answered. An earlier-result answer names that dispute itself; a different-item one does not.
        return (answer.differentItem !== undefined || answer.historyBasis !== undefined)
          && !isHistoryBasisCurrent(answer.historyBasis, matched);
      });
      if (stale) {
        issues.push({ disputeId: draft.row.id, kind: 'stale' });
      }
    }
  }

  return issues;
}

/** What to tell staff about a draft whose history answers no longer hold, or null when it can go out as written. */
export async function draftHistoryIssueMessage(reader: BureauHistoryDbReader, row: DraftHistoryRow): Promise<string | null> {
  const [issue] = await checkDraftHistoryAnswers(reader, [row]);
  if (!issue) return null;
  return issue.kind === 'stale' ? STALE_HISTORY_ANSWER_MESSAGE : UNREADABLE_LETTER_SNAPSHOT_MESSAGE;
}

/** Throws `UnreadableLetterSnapshotError` or `StaleHistoryAnswerError` when any draft cannot be sent as written. */
export async function assertDraftHistoryAnswersCurrent(
  reader: BureauHistoryDbReader,
  rows: readonly DraftHistoryRow[],
): Promise<void> {
  const issues = await checkDraftHistoryAnswers(reader, rows);
  if (issues.length === 0) return;
  const unreadable = issues.filter(issue => issue.kind === 'unreadable').map(issue => issue.disputeId);
  if (unreadable.length > 0) throw new UnreadableLetterSnapshotError(unreadable);
  const stale = issues.filter(issue => issue.kind === 'stale').map(issue => issue.disputeId);
  if (stale.length > 0) throw new StaleHistoryAnswerError(stale);
}
