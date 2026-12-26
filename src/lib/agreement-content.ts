import type { NegativeItemType } from '@/db/schema';
import { lastFour, maskAccountNumber } from '@/lib/account-mask';
import { ITEM_TYPE_LABEL } from '@/lib/fee-terms';
import { AGREEMENT_SIGNING_PLACEHOLDERS } from '@/lib/service-agreement-template';

export { AGREEMENT_SIGNING_PLACEHOLDERS };

/** Every placeholder filled when an agreement is sent. */
export const AGREEMENT_SEND_PLACEHOLDERS = [
  'agreement_number',
  'adverse_items_list',
  'client_address',
  'client_email',
  'client_name',
  'client_phone',
  'company_address',
  'company_name',
  'company_phone',
  'date',
  'service_package',
] as const;

export const AGREEMENT_SIGNING_PLACEHOLDERS_SET: ReadonlySet<string> = new Set(AGREEMENT_SIGNING_PLACEHOLDERS);
export const KNOWN_AGREEMENT_PLACEHOLDERS: ReadonlySet<string> = new Set([
  ...AGREEMENT_SEND_PLACEHOLDERS,
  ...AGREEMENT_SIGNING_PLACEHOLDERS,
]);

export const EMPTY_ADVERSE_ITEMS_MESSAGE =
  'No adverse entries are on file yet. They will be identified from your credit reports.';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Neutralises braces so a filled value containing `{{...}}` never matches or blocks placeholders at signing. */
export function neutralizeBraces(value: string): string {
  return value.replace(/\{/g, '&#123;').replace(/\}/g, '&#125;');
}

/** Escapes HTML characters and neutralises literal braces for safe interpolation into agreement HTML. */
export function escapeAgreementText(value: string): string {
  return neutralizeBraces(escapeHtml(value));
}

/** Renders a multi-line plain text value as escaped HTML joined by `<br/>`. */
export function multilineTextHtml(value: string): string {
  return value
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => escapeAgreementText(line))
    .join('<br/>');
}

export function feeTermsHtml(feeTerms: string): string {
  return feeTerms
    .split('\n')
    .map((line) => `<p style="font-size: 12px; margin: 0 0 6px 0;">${escapeAgreementText(line)}</p>`)
    .join('');
}

/** Derives a short, readable agreement number from the agreement UUID (e.g. `AG-A1B2C3D4`). */
export function formatAgreementNumber(agreementId: string): string {
  const prefix = agreementId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toUpperCase();
  return `AG-${prefix}`;
}

/** Extracts every `{{...}}` placeholder key from a template in order of first appearance. */
export function extractAgreementPlaceholders(template: string): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const match of template.matchAll(/\{\{([^{}]*)\}\}/g)) {
    const key = match[1];
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

/** Returns placeholders present in a template that neither sending nor signing knows how to fill. */
export function findUnknownAgreementPlaceholders(template: string): string[] {
  return extractAgreementPlaceholders(template).filter((key) => !KNOWN_AGREEMENT_PLACEHOLDERS.has(key));
}

const BUREAU_DISPLAY: Readonly<Record<string, string>> = {
  transunion: 'TransUnion',
  experian: 'Experian',
  equifax: 'Equifax',
  all: 'TransUnion, Experian, Equifax',
};

function formatBureaus(item: AdverseItemForAgreement): string {
  const bureaus: string[] = [];
  if (item.onTransunion) bureaus.push('TransUnion');
  if (item.onExperian) bureaus.push('Experian');
  if (item.onEquifax) bureaus.push('Equifax');
  if (bureaus.length > 0) return bureaus.join(', ');

  const fallback = (item.bureau || item.account?.bureau || '').trim().toLowerCase();
  if (!fallback) return '';
  return BUREAU_DISPLAY[fallback] ?? fallback;
}

const HAS_MASK_CHAR = /[*xX•]/;

/** Extracts the last 4 characters only when an account number is already stored in masked form. */
function maskedAccountLastFour(accountNumber: string | null | undefined): string | null {
  if (!accountNumber || !HAS_MASK_CHAR.test(accountNumber)) return null;
  return lastFour(maskAccountNumber(accountNumber));
}

export interface AdverseItemForAgreement {
  creditorName: string;
  itemType: NegativeItemType | string;
  onTransunion?: boolean | null;
  onExperian?: boolean | null;
  onEquifax?: boolean | null;
  bureau?: string | null;
  account?: {
    accountNumber?: string | null;
    bureau?: string | null;
  } | null;
}

/** Formats effective negative items as escaped trusted HTML for the `{{adverse_items_list}}` placeholder. */
export function formatAdverseItemsHtml(items: ReadonlyArray<AdverseItemForAgreement>): string {
  if (items.length === 0) {
    return `<p style="margin: 0; font-size: 12px;">${EMPTY_ADVERSE_ITEMS_MESSAGE}</p>`;
  }

  const listItems = items.map((item) => {
    const creditor = escapeAgreementText(item.creditorName);
    const rawType = item.itemType as NegativeItemType;
    const itemType = escapeAgreementText(ITEM_TYPE_LABEL[rawType] ?? String(item.itemType).replace(/_/g, ' '));
    const bureaus = formatBureaus(item);
    const tail = maskedAccountLastFour(item.account?.accountNumber);
    const meta = [
      bureaus ? escapeAgreementText(bureaus) : '',
      tail ? `ending in ${escapeAgreementText(tail)}` : '',
    ].filter(Boolean).join('; ');
    return `<li style="margin-bottom: 4px;"><strong>${creditor}</strong> — ${itemType}${meta ? ` (${meta})` : ''}</li>`;
  });

  return `<ul style="margin: 0; padding-left: 20px; font-size: 12px;">${listItems.join('')}</ul>`;
}

/**
 * Replaces `{{key}}` with the HTML-escaped, brace-neutralised value. `trustedHtml` keys are
 * inserted as-is and must already be built from escaped text. One pass, so a substituted value
 * that itself contains `{{...}}` is never expanded. Unknown placeholders are left for later
 * stages (signing).
 */
export function fillAgreementTemplate(
  template: string,
  values: Record<string, string>,
  trustedHtml: Record<string, string> = {},
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (placeholder, key: string) => {
    if (Object.hasOwn(trustedHtml, key)) return trustedHtml[key];
    if (Object.hasOwn(values, key)) return escapeAgreementText(values[key]);
    return placeholder;
  });
}
