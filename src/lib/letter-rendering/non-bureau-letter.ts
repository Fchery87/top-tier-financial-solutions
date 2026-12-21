import { randomBytes } from 'node:crypto';
import {
  dunningWindowNotice,
  formatRecipientAddress,
  isNonBureauMethodology,
  type NonBureauMethodology,
  type RecipientAddress,
} from '@/lib/non-bureau-dispute';
import { formatCalendarDate } from './letter-dates';

export interface NonBureauLetterItem {
  creditorName: string;
  originalCreditor?: string;
  accountNumber?: string;
  itemType: string;
  amount?: number;
  dateReported?: string;
  disputedValue?: string;
}

/**
 * The strategy of a letter that is not addressed to a bureau or the CFPB, or null for those two. The recipient decides:
 * a furnisher or collector letter never carries bureau request rules (ADR 0004), so a methodology that is not a
 * non-bureau one (for example `factual` on a direct_dispute) gets the courtesy `direct_dispute` strategy instead of
 * silently keeping the bureau rules.
 */
export function nonBureauMethodologyFor(
  targetRecipient: string,
  methodology?: string,
): NonBureauMethodology | null {
  if (targetRecipient === 'bureau' || targetRecipient === 'cfpb') return null;
  return isNonBureauMethodology(methodology) ? methodology : 'direct_dispute';
}

/** The placeholder a prompt carries in place of a disputed personal value; the real value is put back after generation. */
export function reportedInfoToken(index: number): string {
  return `[[REPORTED_INFO_${index + 1}]]`;
}

export class ReportedInfoTokenError extends Error {
  constructor() {
    super('The draft did not reproduce every [[REPORTED_INFO_n]] placeholder exactly once; keep each placeholder as written.');
    this.name = 'ReportedInfoTokenError';
  }
}

const TOKEN_PATTERN = /\[\[REPORTED_INFO_(\d+)\]\]/g;

/**
 * Replaces each placeholder with its value in one pass, so a value that itself looks like a placeholder is written
 * out literally and never expanded into another slot. Throws when the draft dropped, repeated or invented one.
 */
export function substituteReportedInfo(draft: string, values: Array<string | undefined>): string {
  return substituteMatching(draft, values, TOKEN_PATTERN);
}

function substituteMatching(text: string, values: Array<string | undefined>, pattern: RegExp): string {
  const seen = new Map<number, number>();
  for (const match of text.matchAll(pattern)) {
    const index = Number(match[1]) - 1;
    seen.set(index, (seen.get(index) ?? 0) + 1);
  }
  values.forEach((value, index) => {
    if (value && seen.get(index) !== 1) throw new ReportedInfoTokenError();
  });
  for (const index of seen.keys()) {
    if (!values[index]) throw new ReportedInfoTokenError();
  }
  return text.replace(pattern, (_token, number: string) => values[Number(number) - 1] as string);
}

/**
 * Renders a provider draft and puts the reported values back, touching only the placeholders the draft itself wrote.
 * Each is tagged with a one-off nonce before rendering, so text the renderer adds (an enclosure named after an
 * uploaded file, a creditor name) can look like a placeholder without being counted, replaced or forcing a fallback.
 * The placeholders are then checked against the rendered letter: one the renderer dropped, such as one inside a
 * model-written Enclosures section, counts as missing.
 */
export function renderWithReportedInfo(
  draft: string,
  values: Array<string | undefined>,
  render: (taggedDraft: string) => string,
): string {
  const nonce = randomBytes(8).toString('hex');
  const tagged = draft.replace(TOKEN_PATTERN, (_token, number: string) => `[[REPORTED_INFO_${number}:${nonce}]]`);
  return substituteMatching(render(tagged), values, new RegExp(`\\[\\[REPORTED_INFO_(\\d+):${nonce}\\]\\]`, 'g'));
}

/** The recipient block: the name and, when resolved, the full street address. */
export function renderNonBureauRecipient(name: string, address?: RecipientAddress): string {
  return address ? formatRecipientAddress(name, address) : name;
}

function formatCurrency(cents: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);
}

function formatItemType(type: string): string {
  return type.split('_').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

function itemLines(item: NonBureauLetterItem): string[] {
  const lines = [`Creditor Name: ${item.creditorName}`];
  if (item.originalCreditor) lines.push(`Original Creditor: ${item.originalCreditor}`);
  if (item.accountNumber) lines.push(`Account Number: ****${item.accountNumber.slice(-4)}`);
  lines.push(`Item Type: ${formatItemType(item.itemType)}`);
  if (item.amount) lines.push(`Reported Amount: ${formatCurrency(item.amount)}`);
  if (item.dateReported) lines.push(`Date Reported: ${formatCalendarDate(item.dateReported)}`);
  if (item.disputedValue) lines.push(`Reported information: ${item.disputedValue}`);
  return lines;
}

const SUBJECTS: Record<NonBureauMethodology, string> = {
  debt_validation: 'Re: Request for Debt Validation - FDCPA 15 U.S.C. § 1692g',
  goodwill: 'Re: Goodwill Adjustment Request',
  pay_for_delete: 'Re: Pay-for-Delete Proposal',
  cease_desist: 'Re: Notice to Cease Communication',
  direct_dispute: 'Re: Courtesy Request to Review Account Reporting',
};

function methodologyParagraphs(
  methodology: NonBureauMethodology,
  dunningNoticeDate?: string | Date | null,
): string[] {
  switch (methodology) {
    case 'debt_validation': {
      const elapsed = dunningWindowNotice(dunningNoticeDate);
      return [
        'I am writing about the account below. Under the Fair Debt Collection Practices Act, 15 U.S.C. § 1692g, I request validation of this debt.',
        ...(elapsed ? [`Note: ${elapsed}`] : []),
        'Please provide:',
        '1. The amount of the debt and how it was calculated',
        '2. The name of the current creditor to whom the debt is owed',
        '3. Documentation showing your authority to collect this debt',
      ];
    }
    case 'goodwill':
      return [
        'I am writing to ask for a goodwill adjustment on the account below. This is a voluntary request, and I appreciate your consideration of my circumstances and account history.',
        'If you are able to make a courtesy adjustment to how this account is reported, I would be grateful for it. Please let me know your decision in writing.',
      ];
    case 'pay_for_delete':
      return [
        'I am writing to propose a pay-for-delete arrangement for the account below. Any payment would be conditional on your written agreement.',
        'Please tell me whether you will agree in writing to request deletion of your reporting of this account after cleared payment. No payment is promised until I receive that written agreement.',
      ];
    case 'cease_desist':
      return [
        'I am writing about the account below. Please stop further communication with me about this account, except where the law permits or requires it.',
        'Please confirm in writing that you have noted this request.',
      ];
    case 'direct_dispute':
      return [
        'This is a courtesy request about the account below. I ask that you review how it is reported and correct anything that is inaccurate or incomplete.',
        'Please let me know the result of your review in writing.',
      ];
  }
}

/** The deterministic template body for a non-bureau letter. It never makes a reinvestigation or verification-method demand. */
export function buildNonBureauFallbackBody(input: {
  methodology: NonBureauMethodology;
  clientName: string;
  items: NonBureauLetterItem[];
  /** The recipient-safe statement of the reason codes; see `getNonBureauReasonDescriptions`. */
  reasonDescription?: string;
  customReason?: string;
  dunningNoticeDate?: string | Date | null;
  enclosures: string;
}): string {
  const blocks = input.items.map((item, index) => [
    input.items.length > 1 ? `ACCOUNT ${index + 1}:` : 'ACCOUNT INFORMATION:',
    ...itemLines(item),
  ].join('\n'));
  const sections = [
    SUBJECTS[input.methodology],
    `Account: ${[...new Set(input.items.map(item => item.creditorName))].join(', ')}`,
    'To Whom It May Concern:',
    ...methodologyParagraphs(input.methodology, input.dunningNoticeDate),
    blocks.join('\n\n'),
  ];
  if (input.reasonDescription) sections.push(`Reason for this request: ${input.reasonDescription}`);
  if (input.customReason) sections.push(`Additional Information: ${input.customReason}`);
  sections.push('Thank you for your attention to this matter.', 'Sincerely,', input.clientName, input.enclosures);
  return sections.join('\n\n');
}
