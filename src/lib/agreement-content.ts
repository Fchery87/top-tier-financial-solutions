import sanitize from 'sanitize-html';
import type { NegativeItemType } from '@/db/schema';
import { isAlreadyMaskedAccount, lastFour } from '@/lib/account-mask';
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

const DOUBLE_BRACE = /\{\{|\}\}/;

function stripAllowedRawTokens(html: string, allowed: ReadonlySet<string>): string {
  // A token touching another brace, as in `{{{client_name}}}`, would print stray braces, so it is left for the check to refuse.
  return html.replace(/(?<!\{)\{\{(\w+)\}\}(?!\})/g, (full, key: string) => (allowed.has(key) ? ' ' : full));
}

function renderAgreementPlainText(html: string, decodeEntities: boolean): string {
  return sanitize(html, {
    allowedTags: [],
    allowedAttributes: {},
    allowedSchemes: [],
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard',
    ...(decodeEntities ? {} : { parser: { decodeEntities: false } }),
  });
}

export interface TemplatePlaceholderInspection {
  ok: boolean;
  /** Unknown placeholder keys found in raw or rendered text. */
  unknown: string[];
  /** Known placeholder keys that were entity-encoded or split by formatting instead of a raw `{{key}}` token. */
  broken: string[];
  /** True when unbalanced or malformed `{{` / `}}` braces remain outside named tokens. */
  hasMalformed: boolean;
}

/** Returns placeholders present in a template that neither sending nor signing knows how to fill. */
export function findUnknownAgreementPlaceholders(template: string): string[] {
  return extractAgreementPlaceholders(template).filter((key) => !KNOWN_AGREEMENT_PLACEHOLDERS.has(key));
}

/**
 * Checks a template before sending by removing well-formed raw `{{known_key}}` tokens first, then checking
 * both the remaining raw HTML and its rendered text (tags stripped, comments/script/style ignored, HTML entities
 * decoded) for any leftover `{{` or `}}`.
 */
export function inspectTemplatePlaceholders(template: string): TemplatePlaceholderInspection {
  const withoutValid = stripAllowedRawTokens(template, KNOWN_AGREEMENT_PLACEHOLDERS);
  const rendered = renderAgreementPlainText(withoutValid, true);
  if (!DOUBLE_BRACE.test(withoutValid) && !DOUBLE_BRACE.test(rendered)) {
    return { ok: true, unknown: [], broken: [], hasMalformed: false };
  }

  const unknown: string[] = [];
  const broken: string[] = [];
  const seenUnknown = new Set<string>();
  const seenBroken = new Set<string>();

  const recordKey = (rawKey: string) => {
    const key = rawKey.trim();
    if (!key) return;
    if (KNOWN_AGREEMENT_PLACEHOLDERS.has(key)) {
      if (!seenBroken.has(key)) {
        seenBroken.add(key);
        broken.push(key);
      }
    } else if (!seenUnknown.has(key)) {
      seenUnknown.add(key);
      unknown.push(key);
    }
  };

  for (const match of rendered.matchAll(/\{\{([^{}]+)\}\}/g)) {
    recordKey(match[1]);
  }
  for (const match of withoutValid.matchAll(/\{\{(\w+)\}\}/g)) {
    recordKey(match[1]);
  }

  const renderedWithoutNamed = rendered.replace(/\{\{[^{}]+\}\}/g, (full) => (full.slice(2, -2).trim() ? ' ' : full));
  const rawWithoutNamed = withoutValid.replace(/\{\{(\w+)\}\}/g, ' ');
  const hasMalformed = DOUBLE_BRACE.test(renderedWithoutNamed)
    || (unknown.length === 0 && broken.length === 0 && DOUBLE_BRACE.test(rawWithoutNamed));

  return { ok: false, unknown, broken, hasMalformed };
}

/** Formats a clear user-facing refusal message for an invalid template placeholder inspection result. */
export function formatTemplatePlaceholderError(inspection: TemplatePlaceholderInspection): string {
  const formatKeys = (keys: ReadonlyArray<string>) => keys.map((key) => `{{${key}}}`).join(', ');
  if (inspection.unknown.length > 0 && inspection.broken.length === 0 && !inspection.hasMalformed) {
    return `This agreement template has unsupported placeholders: ${formatKeys(inspection.unknown)}. Update the template before sending.`;
  }
  if (inspection.broken.length > 0 && inspection.unknown.length === 0 && !inspection.hasMalformed) {
    return `This agreement template has placeholders that are broken or split by formatting: ${formatKeys(inspection.broken)}. Update the template before sending.`;
  }
  if (inspection.unknown.length === 0 && inspection.broken.length === 0) {
    return 'This agreement template has a placeholder that is broken or split by formatting. Update the template before sending.';
  }
  const parts: string[] = [];
  if (inspection.unknown.length > 0) parts.push(`unsupported placeholders (${formatKeys(inspection.unknown)})`);
  if (inspection.broken.length > 0) parts.push(`placeholders broken or split by formatting (${formatKeys(inspection.broken)})`);
  if (inspection.hasMalformed) parts.push('a placeholder that is broken or split by formatting');
  return `This agreement template has ${parts.join(' and ')}. Update the template before sending.`;
}

/**
 * Checks stored agreement content at signing time: removes well-formed raw signing tokens, then checks
 * both raw content and tag-stripped text WITHOUT decoding HTML entities (so escaped `&#123;` from client,
 * company, or creditor values remain signable) for any leftover `{{` or `}}`.
 */
export function hasUnfilledAgreementPlaceholders(storedContent: string): boolean {
  const withoutSigning = stripAllowedRawTokens(storedContent, AGREEMENT_SIGNING_PLACEHOLDERS_SET);
  if (DOUBLE_BRACE.test(withoutSigning)) return true;
  const tagStripped = renderAgreementPlainText(withoutSigning, false);
  return DOUBLE_BRACE.test(tagStripped);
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

/** Extracts the last 4 characters only when an account number is already stored as a mask run followed by 4 visible characters. */
function maskedAccountLastFour(accountNumber: string | null | undefined): string | null {
  if (!isAlreadyMaskedAccount(accountNumber, { requireFourVisible: true })) return null;
  return lastFour(accountNumber);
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
