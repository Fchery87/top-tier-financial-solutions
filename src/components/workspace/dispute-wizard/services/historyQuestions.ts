import type { HistoryDisputeRef, HistoryQuestion, HistoryQuestionKind } from '@/lib/bureau-letter-templates';
import type { StaffFactDraft, StaffFactQuestions } from '../types/letter-generation';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseDisputeRef(value: unknown): HistoryDisputeRef | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'string' || !value.id.trim()) return null;
  if (typeof value.sent_date !== 'string' || !value.sent_date.trim()) return null;
  return { id: value.id.trim(), sentDate: value.sent_date.trim() };
}

function parseQuestionKind(value: unknown): HistoryQuestionKind | null {
  return value === 'earlier_result' || value === 'different_item' ? value : null;
}

function parseHistoryQuestion(value: unknown): HistoryQuestion | null {
  if (!isRecord(value)) return null;
  const itemId = typeof value.item_id === 'string' && value.item_id.trim() ? value.item_id.trim() : null;
  const bureau = typeof value.bureau === 'string' && value.bureau.trim() ? value.bureau.trim().toLowerCase() : null;
  const kind = parseQuestionKind(value.question);
  if (!itemId || !bureau || !kind || !Array.isArray(value.disputes)) return null;
  const disputes: HistoryDisputeRef[] = [];
  for (const entry of value.disputes) {
    const parsed = parseDisputeRef(entry);
    if (!parsed) return null;
    disputes.push(parsed);
  }
  return {
    itemId,
    bureau,
    kind,
    disputes,
    ...(value.history_changed === true ? { historyChanged: true } : {}),
  };
}

/** The generate route refused a bureau letter because staff must answer (or re-answer) a dispute history question. */
export class BureauHistoryRefusalError extends Error {
  readonly questions: HistoryQuestion[];
  constructor(message: string, questions: HistoryQuestion[]) {
    super(message);
    this.name = 'BureauHistoryRefusalError';
    this.questions = questions;
  }

  static fromResponse(status: number, data: unknown): BureauHistoryRefusalError | null {
    if (status !== 422 || !isRecord(data) || data.code !== 'BUREAU_TEMPLATE_REFUSED') return null;
    if (!Array.isArray(data.history_questions)) return null;
    const questions = data.history_questions.map(parseHistoryQuestion).filter((entry): entry is HistoryQuestion => entry !== null);
    if (questions.length === 0) return null;
    const message = typeof data.error === 'string' && data.error.trim()
      ? data.error
      : 'Check this item\'s dispute history and answer again.';
    return new BureauHistoryRefusalError(message, questions);
  }
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Formats a YYYY-MM-DD calendar date as "Oct 1, 2026" in UTC so no timezone shifts the day. */
export function formatHistoryDate(sentDate: string): string {
  const match = sentDate.trim().match(DATE_ONLY);
  if (!match) return sentDate;
  const parsed = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(parsed.getTime())) return sentDate;
  return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function formatDateList(dates: string[]): string {
  if (dates.length <= 1) return dates[0] ?? '';
  if (dates.length === 2) return `${dates[0]} and ${dates[1]}`;
  return `${dates.slice(0, -1).join(', ')}, and ${dates[dates.length - 1]}`;
}

export function earlierResultQuestionText(dispute: HistoryDisputeRef): string {
  return `Your letter sent on ${formatHistoryDate(dispute.sentDate)} covered several items. What was this item's result?`;
}

export function differentItemQuestionText(disputes: HistoryDisputeRef[]): string {
  if (disputes.length <= 1) {
    const date = disputes[0] ? formatHistoryDate(disputes[0].sentDate) : '';
    return `Your letter sent on ${date} may be about this item. I checked and it is about a different item.`;
  }
  const uniqueDates = [...new Set(disputes.map(dispute => formatHistoryDate(dispute.sentDate)))];
  if (uniqueDates.length === 1) {
    return `Your ${disputes.length} letters sent on ${uniqueDates[0]} may be about this item. I checked and every one of them is about a different item.`;
  }
  return `Your letters sent on ${formatDateList(uniqueDates)} may be about this item. I checked and every one of them is about a different item.`;
}

function factKey(itemId: string, bureau: string): string {
  return `${itemId}:${bureau.toLowerCase()}`;
}

function sameDisputeIds(
  previous: ReadonlyArray<{ id: string }> | undefined,
  incoming: ReadonlyArray<{ id: string }>,
): boolean {
  if (!previous || previous.length !== incoming.length) return false;
  const prevSet = new Set(previous.map(entry => entry.id));
  const nextSet = new Set(incoming.map(entry => entry.id));
  return prevSet.size === nextSet.size && [...prevSet].every(id => nextSet.has(id));
}

/** Merges refusal questions into wizard state and clears any answer whose target dispute ids changed. */
export function applyHistoryQuestions(
  currentQuestions: Record<string, StaffFactQuestions>,
  currentDrafts: Record<string, StaffFactDraft>,
  incoming: HistoryQuestion[],
): { questions: Record<string, StaffFactQuestions>; drafts: Record<string, StaffFactDraft> } {
  const questions: Record<string, StaffFactQuestions> = { ...currentQuestions };
  const drafts: Record<string, StaffFactDraft> = { ...currentDrafts };

  for (const entry of incoming) {
    const key = factKey(entry.itemId, entry.bureau);
    const existingQuestions = questions[key] ? { ...questions[key] } : {};
    const existingDraft = drafts[key];

    if (entry.kind === 'earlier_result') {
      const idsChanged = !sameDisputeIds(existingQuestions.earlierResult?.disputes, entry.disputes);
      if ((entry.historyChanged || idsChanged) && existingDraft?.earlierResult) {
        drafts[key] = { ...existingDraft, earlierResult: '' };
      }
      if (entry.disputes.length > 0) {
        existingQuestions.earlierResult = {
          disputes: entry.disputes,
          ...(entry.historyChanged ? { historyChanged: true } : {}),
        };
      } else {
        delete existingQuestions.earlierResult;
      }
    } else {
      const idsChanged = !sameDisputeIds(existingQuestions.differentItem?.disputes, entry.disputes);
      if ((entry.historyChanged || idsChanged) && existingDraft?.differentItem) {
        drafts[key] = { ...existingDraft, differentItem: false };
      }
      if (entry.disputes.length > 0) {
        existingQuestions.differentItem = {
          disputes: entry.disputes,
          ...(entry.historyChanged ? { historyChanged: true } : {}),
        };
      } else {
        delete existingQuestions.differentItem;
      }
    }

    if (existingQuestions.earlierResult || existingQuestions.differentItem) {
      questions[key] = existingQuestions;
    } else {
      delete questions[key];
    }
  }

  return { questions, drafts };
}

/** Keeps only entries whose key still applies to a selected item and bureau. */
export function pruneRecordByKeys<T>(record: Record<string, T>, activeKeys: ReadonlySet<string>): Record<string, T> {
  const keys = Object.keys(record);
  if (keys.every(key => activeKeys.has(key))) return record;
  return Object.fromEntries(keys.filter(key => activeKeys.has(key)).map(key => [key, record[key]]));
}

/** Clears history answers (earlierResult, differentItem) while keeping wrongField and frivolousReason. */
export function clearHistoryAnswersFromDrafts(drafts: Record<string, StaffFactDraft>): Record<string, StaffFactDraft> {
  let changed = false;
  const next: Record<string, StaffFactDraft> = {};
  for (const [key, draft] of Object.entries(drafts)) {
    if (draft.earlierResult || draft.differentItem) {
      changed = true;
      const updated: StaffFactDraft = { ...draft, earlierResult: '', differentItem: false };
      if (updated.field || updated.reported || updated.accurate || updated.frivolousReason) {
        next[key] = updated;
      }
    } else {
      next[key] = draft;
    }
  }
  return changed ? next : drafts;
}

/** Builds screen-reader live-region text announcing any open history questions. */
export function historyQuestionsAnnouncement(
  targets: Array<{ key: string; label: string; bureau: string }>,
  historyQuestions: Record<string, StaffFactQuestions>,
  bureauLabelFor: (bureau: string) => string,
): string {
  const parts: string[] = [];
  for (const target of targets) {
    const open = historyQuestions[target.key];
    if (!open) continue;
    const bureau = bureauLabelFor(target.bureau);
    if (open.earlierResult && open.earlierResult.disputes.length > 0) {
      const prefix = open.earlierResult.historyChanged ? 'History changed. ' : '';
      parts.push(`${target.label} at ${bureau}: ${prefix}${earlierResultQuestionText(open.earlierResult.disputes[0])}`);
    }
    if (open.differentItem && open.differentItem.disputes.length > 0) {
      const prefix = open.differentItem.historyChanged ? 'History changed. ' : '';
      parts.push(`${target.label} at ${bureau}: ${prefix}${differentItemQuestionText(open.differentItem.disputes)}`);
    }
  }
  return parts.length > 0
    ? `Required dispute history answers before generating. ${parts.join(' ')}`
    : '';
}
