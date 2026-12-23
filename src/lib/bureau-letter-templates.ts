/**
 * The fact-based bureau templates (ticket 21). Pure: every fact is passed in, loaded from the database by
 * `lib/disputes/bureau-letter-facts`. The only staff-typed facts are the wrong field and the frivolous-notice reason.
 */
import { formatCalendarDate } from '@/lib/letter-rendering/letter-dates';
import { REASON_CODE_DESCRIPTIONS } from '@/lib/letter-rendering/letter-prompt-data';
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

/** What staff type for one item at one bureau. */
export interface StaffItemFacts {
  wrongField?: WrongField;
  frivolousReason?: string;
}

/** A sent dispute of one item with one bureau. Dates are business calendar dates (YYYY-MM-DD). */
export interface EarlierBureauDispute {
  date: string;
  outcome: 'unanswered' | 'result_not_recorded' | 'verified' | 'no_response' | 'frivolous' | 'updated' | 'deleted';
  deadline: string | null;
  trackingNumber: string | null;
  methodOfVerification: boolean;
}

export type ReportingPeriod =
  | { state: 'ended'; endedOn: string }
  | { state: 'not_ended' | 'report_date_only' | 'unknown' };

export interface BureauLetterFacts {
  today: string;
  /** Oldest first. */
  earlier: EarlierBureauDispute[];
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
  constructor(readonly missingFact: BureauRefusalFact, message: string) {
    super(message);
    this.name = 'BureauTemplateRefusedError';
  }
}

export type BureauTemplateChoice =
  | { template: BureauLetterTemplate; earlier?: EarlierBureauDispute; warning?: string }
  | { missingFact: BureauRefusalFact; message: string };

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
}

const BUREAU_NAMES: Record<string, string> = { transunion: 'TransUnion', experian: 'Experian', equifax: 'Equifax' };

export function bureauDisplayName(bureau: string): string {
  const key = bureau.trim().toLowerCase();
  return BUREAU_NAMES[key] ?? getSecondaryBureau(key)?.name ?? bureau;
}

const DATE_OR_AMOUNT_OR_NUMBER = /(\d{4}-\d{2}-\d{2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\$\s?\d[\d,]*(?:\.\d+)?)|(\d(?:[ -]?\d){6,})/g;

/**
 * A typed account number or SSN is cut to its last four digits; dates and dollar amounts are left alone. Written as
 * words, not ****1234: letter lint reads that as an account number and blocks one that is not an item's.
 */
export function maskLongNumbers(text: string): string {
  return text.replace(DATE_OR_AMOUNT_OR_NUMBER, (match, kept: string | undefined) => kept ? match : `ending in ${match.replace(/\D/g, '').slice(-4)}`);
}

const shown = (date: string) => formatCalendarDate(date);

/** Selects the template for one item from its recorded history. History decides, never the round number. */
export function chooseBureauLetterTemplate(facts: BureauLetterFacts, itemLabel = 'this item'): BureauTemplateChoice {
  const earlier = facts.earlier.at(-1);
  const refuse = (missingFact: BureauRefusalFact, message: string) => ({ missingFact, message });

  if (earlier?.outcome === 'result_not_recorded') {
    return refuse('response result', `A response to the earlier dispute of ${itemLabel} was received but its result is not recorded. Record the result first.`);
  }
  if (earlier && (earlier.outcome === 'unanswered' || earlier.outcome === 'no_response')) {
    if (!earlier.deadline) {
      return refuse('response deadline', `The earlier dispute of ${itemLabel} has no recorded response deadline. Record its response before sending another.`);
    }
    // Passed only from the day after the deadline, on the business calendar.
    if (earlier.deadline >= facts.today) {
      return refuse('passed deadline', `The response deadline for the earlier dispute of ${itemLabel} is ${shown(earlier.deadline)} and has not passed.`);
    }
  }
  if (facts.obsoleteChosen && facts.reportingPeriod && facts.reportingPeriod.state !== 'ended') {
    return refuse('reporting-period end', facts.reportingPeriod.state === 'not_ended'
      ? `The reporting period for ${itemLabel} has not ended, so it cannot be disputed as obsolete.`
      : `No date of first delinquency or removal date is recorded for ${itemLabel}, so it cannot be disputed as obsolete.`);
  }
  if (facts.reportingPeriod?.state === 'ended') return { template: 'obsolete_item', earlier };

  if (!earlier) {
    return facts.staff.wrongField || facts.findings.length > 0
      ? { template: 'first_dispute' }
      : { template: 'first_dispute', warning: `No specific reporting error has been recorded for ${itemLabel}.` };
  }

  switch (earlier.outcome) {
    case 'frivolous':
      return facts.staff.frivolousReason
        ? { template: 'frivolous_reply', earlier }
        : refuse('frivolous-notice reason', `The bureau called the earlier dispute of ${itemLabel} frivolous. Enter the reason the bureau gave.`);
    case 'unanswered':
    case 'no_response':
      return { template: 'missed_deadline', earlier };
    case 'verified':
      if (earlier.methodOfVerification && facts.newFacts.length === 0) {
        return refuse('new facts', `${itemLabel} was already verified after a method-of-verification request, and there are no new facts to send.`);
      }
      if (facts.requestedType === 'method_of_verification') return { template: 'method_of_verification', earlier };
      return { template: facts.newFacts.length > 0 ? 'new_evidence' : 'method_of_verification', earlier };
    default:
      return { template: 'first_dispute', earlier };
  }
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
      const period = facts.reportingPeriod as { endedOn: string };
      return `${prior}The reporting period for ${subject} ended on ${shown(period.endedOn)}, so FCRA Section 605 no longer permits it to be reported. A later sale, collection placement or message from me does not restart that period. Please delete it.`;
    }
  }
}

/** One item's section. Single and combined letters both print this, so they cannot drift apart. */
function renderItemSection(item: BureauLetterItem & { facts: BureauLetterFacts }): string {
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
  const sections = input.items.map(renderItemSection);
  const reasons = [...new Set(input.reasonCodes
    .filter(code => !HISTORY_REASON_CODES.has(code) && Object.hasOwn(REASON_CODE_DESCRIPTIONS, code))
    .map(code => REASON_CODE_DESCRIPTIONS[code]))];
  const staffNote = input.customReason?.trim();
  const repeatsNote = staffNote && input.items.some(item => item.instruction?.trim() === staffNote);
  return [
    `Re: Dispute of information on my ${bureau} credit report`,
    'To Whom It May Concern:',
    `I am writing about the following information on my ${bureau} ${input.items.every(item => item.kind === 'secondary_bureau') ? 'file' : 'credit report'}.`,
    reasons.join(' '),
    staffNote && !repeatsNote ? sentence(staffNote) : '',
    ...sections,
    'Please send me written notice of the results of your reinvestigation and an updated copy of my report.',
    'Sincerely,',
    input.clientName,
  ].filter(Boolean).join('\n\n');
}
