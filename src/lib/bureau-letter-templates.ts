/**
 * The fact-based bureau templates (ticket 21). Pure: every fact is passed in, loaded from the database by
 * `lib/disputes/bureau-letter-facts`. The only facts staff state are the wrong field, the frivolous-notice reason, one
 * item's result from a response to several items, and that a possible earlier dispute was about another item.
 */
import { formatCalendarDate } from '@/lib/letter-rendering/letter-dates';
import { REASON_CODE_DESCRIPTIONS } from '@/lib/letter-rendering/letter-prompt-data';
import type { EarlierItemResult } from '@/lib/earlier-item-results';
import { getSecondaryBureau } from '@/lib/secondary-bureaus';

export type BureauLetterTemplate =
  | 'first_dispute'
  | 'method_of_verification'
  | 'missed_deadline'
  | 'new_evidence'
  | 'frivolous_reply'
  | 'obsolete_item';

export type BureauItemKind = 'tradeline' | 'personal_info' | 'inquiry' | 'secondary_bureau';

export interface WrongField {
  field: string;
  reported: string;
  accurate: string;
}

/** Staff's statement of one item's result from one specific combined earlier dispute. */
export interface EarlierResultAnswer {
  disputeId: string;
  result: EarlierItemResult;
}

/** Staff's confirmation that specific possible earlier matches are about another item. */
export interface DifferentItemAnswer {
  disputeIds: string[];
}

/** What staff type for one item at one bureau. */
export interface StaffItemFacts {
  wrongField?: WrongField;
  frivolousReason?: string;
  /** What the bureau's response said about this item, when the earlier dispute covered several. */
  earlierResult?: EarlierResultAnswer;
  /** Staff checked the disputes that may be about this item: they are about another one. */
  differentItem?: DifferentItemAnswer;
}

/** One earlier dispute referenced by an open history question returned on refusal. */
export interface HistoryDisputeRef {
  id: string;
  /** Business calendar date (YYYY-MM-DD) when the dispute was sent. */
  sentDate: string;
}

/** Upper bound shared between history-question responses and the request schema so every question is answerable. */
export const MAX_HISTORY_QUESTION_DISPUTE_IDS = 100;

export type HistoryQuestionKind = 'earlier_result' | 'different_item';

/** An open history question (or cleared stale answer) returned when a bureau letter is refused. */
export interface HistoryQuestion {
  itemId: string;
  bureau: string;
  kind: HistoryQuestionKind;
  /** Current matching disputes to answer about. Empty when a stale answer is no longer needed. */
  disputes: HistoryDisputeRef[];
  /** True when the submitted answer's dispute id(s) no longer match the current history. */
  historyChanged?: boolean;
}

/** A sent dispute of one item with one bureau. Dates are business calendar dates (YYYY-MM-DD). */
export interface EarlierBureauDispute {
  date: string;
  /** `combined_result`: one result was recorded for a dispute of several items, so it says nothing about any one. */
  outcome: 'unanswered' | 'result_not_recorded' | 'combined_result' | 'verified' | 'no_response' | 'frivolous' | 'updated' | 'deleted';
  deadline: string | null;
  trackingNumber: string | null;
  methodOfVerification: boolean;
}

export type ReportingPeriod =
  /** `endedOn` is left out when the date would be an estimate (only the last activity is known). */
  | { state: 'ended'; endedOn?: string }
  | { state: 'not_ended' | 'report_date_only' | 'unknown' };

export interface BureauLetterFacts {
  today: string;
  /** Oldest first. */
  earlier: EarlierBureauDispute[];
  /** Sent disputes that may be about this item but could not be matched for certain. The letter never states them. */
  possibleEarlier?: EarlierBureauDispute[];
  round?: number;
  /** The dispute type staff or the automation asked for. */
  requestedType?: string;
  newFacts: string[];
  staff: StaffItemFacts;
  /** Tradelines only. */
  reportingPeriod?: ReportingPeriod;
  obsoleteChosen?: boolean;
  findings: string[];
}

export type BureauRefusalFact =
  | 'passed deadline'
  | 'response deadline'
  | 'response result'
  | 'frivolous-notice reason'
  | 'new facts'
  | 'reporting-period end';

export class BureauTemplateRefusedError extends Error {
  readonly code = 'BUREAU_TEMPLATE_REFUSED';
  readonly questions: HistoryQuestion[];
  constructor(readonly missingFact: BureauRefusalFact, message: string, questions: HistoryQuestion[] = []) {
    super(message);
    this.name = 'BureauTemplateRefusedError';
    this.questions = questions;
  }
}

export type BureauTemplateChoice =
  | { template: BureauLetterTemplate; earlier?: EarlierBureauDispute; warning?: string }
  | { missingFact: BureauRefusalFact; message: string; questionKind?: HistoryQuestionKind };

export interface BureauLetterItem {
  kind?: BureauItemKind;
  creditorName: string;
  originalCreditor?: string;
  accountNumber?: string;
  itemType: string;
  amount?: number;
  dateReported?: string;
  disputedValue?: string;
  /** What staff wrote about this item. */
  instruction?: string;
  /** The reasons for this item; left out, the letter's reasons apply. */
  reasonCodes?: string[];
}

const BUREAU_NAMES: Record<string, string> = { transunion: 'TransUnion', experian: 'Experian', equifax: 'Equifax' };

export function bureauDisplayName(bureau: string): string {
  const key = bureau.trim().toLowerCase();
  return BUREAU_NAMES[key] ?? getSecondaryBureau(key)?.name ?? bureau;
}

const SPACE = String.raw`[^\S\r\n]`;
const DASH = String.raw`[-_\u2010-\u2015\u2212]`;
/** The next group starts a slashed date or an amount, so the run of digits ends before it. */
const NOT_DATE_OR_MONEY = String.raw`(?!\d{1,2}/\d|\d{1,3}[.,]\d|(?<=${SPACE})\d+\.\d{2}(?!\d))`;
/** Typed straight into what follows ("123 45 6789.00"), an SSN or card is still one. */
const WHOLE_BEFORE_MARK = String.raw`\d{3}(?:${SPACE}|${DASH})\d{2}(?:${SPACE}|${DASH})\d{4}(?=[.,/]\d)|\d{4}(?:(?:${SPACE}|${DASH})\d{4}){3}(?=[.,/]\d)`;
// In order: groups of digits set apart by one repeated . , or / ; dates and money, which are kept; groups set apart by
// spaces and dashes in any mix; else one token at a time. The groups are how a card, account number or SSN is typed.
const KEPT_OR_CANDIDATE = new RegExp([
  String.raw`(?<![\w$.,/-])(\d{2,6}([.,/])\d{2,6}(?:\2\d{1,6})+)(?!\d)`,
  String.raw`((?<![\w-])(?:\d{4}-\d{2}-\d{2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4})(?![\w-])|\$(?!\s?\d{3}${DASH}\d{2}${DASH}\d{4}(?!\d))\s?\d[\d,]*(?:\.\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.\d{2}(?!\d))`,
  String.raw`(?<![\w.,/-])(${WHOLE_BEFORE_MARK}|\d{2,}(?:(?:${SPACE}|${DASH})+${NOT_DATE_OR_MONEY}\d+)+)(?!\d)`,
  String.raw`([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)`,
].join('|'), 'g');
const MONTH = String.raw`(?:0?[1-9]|1[0-2])`;
const DAY = String.raw`(?:0?[1-9]|[12]\d|3[01])`;
/** A dashed date, or a month and year, standing alone among spaced numbers. */
const DASHED_DATE = new RegExp(String.raw`(?<!\S)(?:(?:19|20)\d{2}-${MONTH}(?:-${DAY})?|(?:${MONTH}-${DAY}|${DAY}-${MONTH})-(?:(?:19|20)?\d{2})|${MONTH}-(?:19|20)\d{2})(?!\S)`, 'g');
/** A card number typed with commas between its groups. */
const COMMA_CARD = new RegExp(String.raw`(?<![\w$.,/-])(?:[3-6]\d{3}(?:,${SPACE}+\d{4}){3}|3[47]\d{2},${SPACE}+\d{6},${SPACE}+\d{5})(?!\d|[.,/]\d)`, 'g');
const MONEY_BEFORE = /(?:balances?|amounts?|limits?|payments?|owed?|paid|past due)(?:\s+(?:is|are|of|was|were|at|reported as|listed as|shown as))*\s*[:=]?\s*$/i;
const isMoneyField = (field: string) => /balance|amount|limit|payment|past due|owed/i.test(field)
  && !/account|number|ssn|status|history|date|rating/i.test(field);
const isAccountNumberField = (field: string) => /\b(?:account|acct|card|loan|member|reference)\.?\s*(?:numbers?|nos?\b|nbr|#)|\bssn\b|social security/i.test(field);
/** No reported amount has this many digits; card and account numbers do. */
const NEVER_MONEY = 12;
const DAYS_LATE = (group: string) => Number(group) % 30 === 0 && Number(group) <= 180;
const YEAR = /^(?:19|20)\d{2}$/;
/** Loosely spaced numbers can be two separate ones, unless the field says otherwise; a tight run such as 1234-5678 is one. */
const longEnough = (groups: string, digits: number, field?: string) =>
  digits >= (/\s/.test(groups) && !(field !== undefined && isAccountNumberField(field)) ? 9 : 7);
/** Card length and the check digit every card carries. About one list of balances in ten passes, so use it with other evidence. */
function passesCardCheck(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  const sum = [...digits].reverse().reduce((total, digit, index) => {
    const value = Number(digit) * (index % 2 === 1 ? 2 : 1);
    return total + (value > 9 ? value - 9 : value);
  }, 0);
  return sum % 10 === 0;
}
const isSsn = (parts: string[]) => parts.map(part => part.length).join('-') === '3-2-4';

/**
 * A typed account number or SSN is cut to its last four digits, whatever separates or mixes it; dates and money are
 * left alone (`field` names what a bare value is). Written as words, not ****1234: letter lint reads that as an
 * account number and blocks one that is not an item's.
 */
export function maskLongNumbers(input: string, field?: string): string {
  const text = input.replace(COMMA_CARD, (match: string, at: number) => {
    if ((field !== undefined && isMoneyField(field)) || MONEY_BEFORE.test(input.slice(0, at))) return match;
    const digits = match.replace(/\D/g, '');
    return passesCardCheck(digits) ? `ending in ${digits.slice(-4)}` : match;
  });
  return text.replace(KEPT_OR_CANDIDATE, (match, groups: string | undefined, _separator: string | undefined, kept: string | undefined, spaced: string | undefined, _token: string | undefined, at: number): string => {
    const digits = match.replace(/\D/g, '');
    const masked = `ending in ${digits.slice(-4)}`;
    const saysMoney = (field !== undefined && isMoneyField(field))
      || MONEY_BEFORE.test(text.slice(0, at)) || /^\s*dollars\b/i.test(text.slice(at + match.length));
    const money = digits.length < NEVER_MONEY && saysMoney;
    if (groups) {
      const parts = groups.split(/\D+/);
      if (parts.every(DAYS_LATE)) return match;
      return isSsn(parts) || digits.length >= NEVER_MONEY ? masked : match;
    }
    if (kept) return digits.length >= NEVER_MONEY ? masked : match;
    if (spaced) {
      const dates = spaced.match(DASHED_DATE);
      if (dates) {
        const rest = spaced.split(DASHED_DATE);
        const outside = rest.join('').replace(/\D/g, '');
        // One date inside a card number does not make it two short numbers.
        if (!saysMoney && dates.length === 1 && passesCardCheck(outside)) return `ending in ${outside.slice(-4)} ${dates[0]}`;
        return rest.map((part, index) => maskLongNumbers(part, field) + (dates[index] ?? '')).join('');
      }
      const parts = spaced.split(/\D+/);
      if (parts.every(DAYS_LATE) || parts.every(part => YEAR.test(part))) return match;
      // A day and a year, as in "March 13 2024 500".
      if (parts[0].length <= 2 && Number(parts[0]) <= 31 && YEAR.test(parts[1]) && digits.length < NEVER_MONEY) return match;
      return !isSsn(parts) && (money || !longEnough(spaced, digits.length, field)) ? match : masked;
    }
    if (/[A-Za-z]/.test(match)) return digits.length < 5 || match.length < 8 ? match : masked;
    return digits.length < 7 || money ? match : masked;
  });
}

const shown = (date: string) => formatCalendarDate(date);

const OPEN_OUTCOMES = new Set<EarlierBureauDispute['outcome']>(['unanswered', 'no_response']);

/** Selects the template for one item from its recorded history. History decides, never the round number. */
export function chooseBureauLetterTemplate(facts: BureauLetterFacts, itemLabel = 'this item'): BureauTemplateChoice {
  const earlier = facts.earlier.at(-1);
  const possible = facts.possibleEarlier ?? [];
  const refuse = (missingFact: BureauRefusalFact, message: string, questionKind?: HistoryQuestionKind) =>
    ({ missingFact, message, ...(questionKind ? { questionKind } : {}) });
  // Passed only from the day after the deadline, on the business calendar.
  const stillOpen = (dispute: EarlierBureauDispute) => OPEN_OUTCOMES.has(dispute.outcome) && (!dispute.deadline || dispute.deadline >= facts.today);

  // Staff clear all of these with one tick, so a refusal names every one of them.
  const possibleDates = [...new Set(possible.map(dispute => shown(dispute.date)))];
  const several = possible.length > 1;
  const openPossible = possible.find(stillOpen);
  if (openPossible) {
    return refuse(openPossible.deadline ? 'passed deadline' : 'response deadline', several
      ? `${possible.length} earlier disputes may be about ${itemLabel}, sent on ${possibleDates.join('; ')}. The one sent on ${shown(openPossible.date)} is still awaiting a response. If every one of them is about a different item, confirm that in this item's facts in the dispute wizard. If not, record its response first.`
      : `A dispute sent on ${shown(openPossible.date)} may be about ${itemLabel} and is still awaiting a response. If it is about a different item, confirm that in this item's facts in the dispute wizard. If not, record its response first.`, 'different_item');
  }
  if (earlier?.outcome === 'result_not_recorded') {
    return refuse('response result', `A response to the earlier dispute of ${itemLabel} was received but its result is not recorded. Record the result first.`);
  }
  if (earlier && stillOpen(earlier)) {
    return earlier.deadline
      ? refuse('passed deadline', `The response deadline for the earlier dispute of ${itemLabel} is ${shown(earlier.deadline)} and has not passed.`)
      : refuse('response deadline', `The earlier dispute of ${itemLabel} has no recorded response deadline. Record its response before sending another.`);
  }
  if (facts.obsoleteChosen && facts.reportingPeriod && facts.reportingPeriod.state !== 'ended') {
    return refuse('reporting-period end', facts.reportingPeriod.state === 'not_ended'
      ? `The reporting period for ${itemLabel} has not ended, so it cannot be disputed as obsolete.`
      : `No date of first delinquency or removal date is recorded for ${itemLabel}, so it cannot be disputed as obsolete.`);
  }

  const warnings = possible.map(dispute => `A dispute sent on ${shown(dispute.date)} may be about ${itemLabel}. It could not be matched for certain, so the letter does not mention it. Check it before sending.`);
  const chosen = (template: BureauLetterTemplate) => ({ template, earlier, ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}) });

  if (facts.reportingPeriod?.state === 'ended') return chosen('obsolete_item');

  if (!earlier) {
    if ((facts.round ?? 1) >= 2) warnings.push(`Round ${facts.round} was chosen, but no earlier sent dispute of ${itemLabel} with this bureau is on record. The letter is written as a first dispute.`);
    if (!facts.staff.wrongField && facts.findings.length === 0) warnings.push(`No specific reporting error has been recorded for ${itemLabel}.`);
    return chosen('first_dispute');
  }

  switch (earlier.outcome) {
    case 'combined_result':
      return refuse('response result', `The dispute sent on ${shown(earlier.date)} covered several items and its result is not recorded per item, so a letter cannot say what happened to ${itemLabel}. Read the bureau's response and choose this item's result in its facts in the dispute wizard.`, 'earlier_result');
    case 'frivolous':
      return facts.staff.frivolousReason
        ? chosen('frivolous_reply')
        : refuse('frivolous-notice reason', `The bureau called the earlier dispute of ${itemLabel} frivolous. Enter the reason the bureau gave.`);
    case 'unanswered':
    case 'no_response': {
      const answeredSince = possible.some(dispute => dispute.date > earlier.date && !OPEN_OUTCOMES.has(dispute.outcome));
      return answeredSince
        ? refuse('response result', `A later dispute that may be about ${itemLabel} has a response, so the letter cannot say none was received. ${several ? `Disputes that may be about it were sent on ${possibleDates.join('; ')}. If every one of them` : 'If it'} is about a different item, confirm that in this item's facts in the dispute wizard.`, 'different_item')
        : chosen('missed_deadline');
    }
    case 'verified':
      if (earlier.methodOfVerification && facts.newFacts.length === 0) {
        return refuse('new facts', `${itemLabel} was already verified after a method-of-verification request, and there are no new facts to send.`);
      }
      if (facts.requestedType === 'method_of_verification') return chosen('method_of_verification');
      return chosen(facts.newFacts.length > 0 ? 'new_evidence' : 'method_of_verification');
    default:
      return chosen('first_dispute');
  }
}

/** Anything but a first dispute. Such a letter states recorded history, so only the template writes it. */
export function isBureauFollowUp(facts: BureauLetterFacts | undefined): boolean {
  if (!facts) return false;
  if (facts.earlier.length > 0) return true;
  const choice = chooseBureauLetterTemplate(facts);
  return !('template' in choice) || choice.template !== 'first_dispute';
}

const KIND_WORDS: Record<BureauItemKind, { heading: string; subject: string }> = {
  tradeline: { heading: 'Account', subject: 'this account' },
  inquiry: { heading: 'Inquiry', subject: 'this inquiry' },
  personal_info: { heading: 'Personal information', subject: 'this personal information' },
  secondary_bureau: { heading: 'File held by', subject: 'my file' },
};

const titleCase = (value: string) => value.split('_').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
const lastFour = (accountNumber?: string) => accountNumber ? `****${accountNumber.slice(-4)}` : '';
const unpunctuated = (text: string) => text.trim().replace(/[.!?;,\s]+$/, '');
const sentence = (text: string) => /[.!?]["')]?$/.test(text.trim()) ? text.trim() : `${unpunctuated(text)}.`;

export function bureauItemLabel(item: Pick<BureauLetterItem, 'kind' | 'creditorName' | 'itemType'>): string {
  const kind = item.kind ?? 'tradeline';
  if (kind === 'personal_info') return `${titleCase(item.itemType.replace(/^personal_info_/, ''))}`;
  return item.creditorName;
}

function templateParagraph(
  template: BureauLetterTemplate,
  earlier: EarlierBureauDispute | undefined,
  facts: BureauLetterFacts,
  subject: string,
): string {
  const prior = earlier
    ? `On ${shown(earlier.date)}, I sent you a written dispute about ${subject}${earlier.trackingNumber ? ` (tracking number ${earlier.trackingNumber})` : ''}. `
    : '';
  const reinvestigate = `Please conduct a reasonable reinvestigation under FCRA Section 611(a)(1), and under Section 611(a)(5)(A) delete or modify anything that is inaccurate, incomplete or cannot be verified.`;
  switch (template) {
    case 'first_dispute': {
      const result = earlier ? `You reported the result of that dispute as ${earlier.outcome}. ` : '';
      return `${prior}${result}I dispute the accuracy and completeness of ${subject}. ${reinvestigate}`;
    }
    case 'method_of_verification':
      return `${prior}You responded that the information was verified. I disagree. Under FCRA Section 611(a)(6)(B)(iii) and Section 611(a)(7), please send me, within 15 days of receiving this request, a description of the procedure used to determine the accuracy and completeness of the information, including the business name and address of any furnisher contacted and, if reasonably available, its telephone number. Please also delete or modify anything that is inaccurate or cannot be verified.`;
    case 'missed_deadline':
      return `${prior}The response deadline was ${shown(earlier!.deadline!)}, and I have not received the results of a reinvestigation. ${reinvestigate}`;
    case 'new_evidence':
      return `${prior}You responded that the information was verified. I disagree. My earlier dispute did not include the following:\n${facts.newFacts.map(fact => `- ${sentence(fact)}`).join('\n')}\nPlease conduct a new reasonable reinvestigation that considers this information, and delete or modify anything that is inaccurate, incomplete or cannot be verified.`;
    case 'frivolous_reply':
      return `${prior}You notified me that you considered that dispute frivolous or irrelevant, and gave this reason: "${unpunctuated(facts.staff.frivolousReason!)}". FCRA Section 611(a)(3) requires such a notice to state the reasons and to identify the information needed to investigate. I ask you to reinvestigate ${subject} under Section 611(a)(1). If you still consider my dispute insufficient, please tell me specifically what information you need.`;
    case 'obsolete_item': {
      const period = facts.reportingPeriod as { endedOn?: string };
      const ended = period.endedOn ? `ended on ${shown(period.endedOn)}` : 'has ended';
      return `${prior}The reporting period for ${subject} ${ended}, so FCRA Section 605 no longer permits it to be reported. A later sale, collection placement or message from me does not restart that period. Please delete it.`;
    }
  }
}

/** One item's section. Single and combined letters both print this, so they cannot drift apart. */
function renderItemSection(item: BureauLetterItem & { facts: BureauLetterFacts }, letterReasonCodes: string[]): string {
  const kind = item.kind ?? 'tradeline';
  const words = KIND_WORDS[kind];
  const label = bureauItemLabel(item);
  const choice = chooseBureauLetterTemplate(item.facts, label);
  if ('missingFact' in choice) throw new BureauTemplateRefusedError(choice.missingFact, choice.message);

  const account = lastFour(item.accountNumber);
  const lines = [
    `${words.heading}: ${label}${account ? ` (account number ${account})` : ''}`,
    item.originalCreditor ? `Original creditor: ${item.originalCreditor}` : '',
    item.amount ? `Reported amount: ${new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(item.amount / 100)}` : '',
    item.dateReported ? `Date reported: ${shown(item.dateReported)}` : '',
    item.disputedValue ? `Reported information: ${item.disputedValue}` : '',
    templateParagraph(choice.template, choice.earlier, item.facts, words.subject),
    reasonSentences(item.reasonCodes ?? letterReasonCodes),
  ];
  const wrong = item.facts.staff.wrongField;
  if (wrong) {
    const field = unpunctuated(wrong.field);
    lines.push(`${field.charAt(0).toUpperCase()}${field.slice(1)} is reported as ${unpunctuated(wrong.reported)}. The accurate information is ${unpunctuated(wrong.accurate)}.`);
  }
  const findings = [...new Set(item.facts.findings)]
    .filter(finding => !(choice.template === 'new_evidence' && item.facts.newFacts.includes(finding)))
    // The obsolete paragraph already states when the period ended.
    .filter(finding => !(choice.template === 'obsolete_item' && /reporting period ended/i.test(finding)));
  if (findings.length > 0) lines.push(`Specific reporting concerns:\n${findings.map(finding => `- ${sentence(finding)}`).join('\n')}`);
  if (item.instruction?.trim()) lines.push(sentence(item.instruction));
  return lines.filter(Boolean).join('\n');
}

/** Codes that describe the dispute history. The templates state the recorded history themselves. */
const HISTORY_REASON_CODES = new Set([
  'previously_disputed', 'request_verification_method', 'method_of_verification', 'no_response', 'demand_deletion',
  'new_evidence', 'repeat_verification', 'fcra_non_compliance', 'obsolete',
]);

function reasonSentences(reasonCodes: string[]): string {
  return [...new Set(reasonCodes
    .filter(code => !HISTORY_REASON_CODES.has(code) && Object.hasOwn(REASON_CODE_DESCRIPTIONS, code))
    .map(code => REASON_CODE_DESCRIPTIONS[code]))].join(' ');
}

/** A bureau's words as the frivolous reply quotes them. */
export const quotedBureauWords = (reason: string) => unpunctuated(reason);

export interface BureauLetterBodyInput {
  clientName: string;
  bureau: string;
  reasonCodes: string[];
  customReason?: string;
  items: Array<BureauLetterItem & { facts: BureauLetterFacts }>;
}

/** The body of a letter to a bureau, from the subject line to the signature. */
export function buildBureauLetterBody(input: BureauLetterBodyInput): string {
  const bureau = bureauDisplayName(input.bureau);
  const sections = input.items.map(item => renderItemSection(item, input.reasonCodes));
  const staffNote = input.customReason?.trim();
  const repeatsNote = staffNote && input.items.some(item => item.instruction?.trim() === staffNote);
  return [
    `Re: Dispute of information on my ${bureau} credit report`,
    'To Whom It May Concern:',
    `I am writing about the following information on my ${bureau} ${input.items.every(item => item.kind === 'secondary_bureau') ? 'file' : 'credit report'}.`,
    staffNote && !repeatsNote ? sentence(staffNote) : '',
    ...sections,
    'Please send me written notice of the results of your reinvestigation and an updated copy of my report.',
    'Sincerely,',
    input.clientName,
  ].filter(Boolean).join('\n\n');
}

const OUTCOME_SENTENCES: Partial<Record<EarlierBureauDispute['outcome'], (bureau: string) => string>> = {
  verified: bureau => `${bureau} responded that the information was verified.`,
  frivolous: bureau => `${bureau} responded that the dispute was frivolous or irrelevant.`,
  updated: bureau => `${bureau} reported that the information was updated.`,
  deleted: bureau => `${bureau} reported that the information was deleted.`,
  result_not_recorded: bureau => `${bureau} sent a response.`,
  combined_result: bureau => `${bureau} responded to that dispute, which covered several items.`,
};

/** One line of the complaint's history. A missed response is stated only once its deadline has passed. */
function complaintLine(dispute: EarlierBureauDispute, bureau: string, today: string): string {
  const sent = `On ${shown(dispute.date)}, I sent ${bureau} a written dispute${dispute.trackingNumber ? ` (tracking number ${dispute.trackingNumber})` : ''}.`;
  const outcome = OPEN_OUTCOMES.has(dispute.outcome)
    ? (dispute.deadline && dispute.deadline < today ? `The response deadline was ${shown(dispute.deadline)}, and I have not received the results of a reinvestigation.` : '')
    : OUTCOME_SENTENCES[dispute.outcome]?.(bureau) ?? '';
  return `- ${[sent, outcome].filter(Boolean).join(' ')}`;
}

/** The body of a complaint to the CFPB about how one bureau reports the items. Recorded facts only. */
export function buildCfpbComplaintBody(input: BureauLetterBodyInput): string {
  const bureau = bureauDisplayName(input.bureau);
  const sections = input.items.map(item => {
    const account = lastFour(item.accountNumber);
    const findings = [...new Set(item.facts.findings)];
    const concerns = [reasonSentences(item.reasonCodes ?? input.reasonCodes), ...findings.map(sentence)].filter(Boolean);
    return [
      `${KIND_WORDS[item.kind ?? 'tradeline'].heading}: ${bureauItemLabel(item)}${account ? ` (account number ${account})` : ''}`,
      item.originalCreditor ? `Original creditor: ${item.originalCreditor}` : '',
      item.facts.earlier.length > 0 ? `My earlier disputes:\n${item.facts.earlier.map(dispute => complaintLine(dispute, bureau, item.facts.today)).join('\n')}` : '',
      concerns.length > 0 ? `What I believe is wrong:\n${concerns.map(concern => `- ${concern}`).join('\n')}` : '',
    ].filter(Boolean).join('\n');
  });
  const staffNote = input.customReason?.trim();
  return [
    `Re: Complaint about information on my ${bureau} credit report`,
    'To the Consumer Financial Protection Bureau:',
    `I am filing a complaint about how ${bureau} reports the following.`,
    ...sections,
    staffNote ? sentence(staffNote) : '',
    `I ask that ${bureau} be required to respond to this complaint, that anything inaccurate, incomplete or unverifiable be corrected or deleted, and that I be sent the result.`,
    'Sincerely,',
    input.clientName,
  ].filter(Boolean).join('\n\n');
}
