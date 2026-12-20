// SmartCredit HTML credit report parser.
// Each tradeline becomes one account per reporting bureau, linked by tradelineGroup.
// Statuses come only from the dedicated status rows (see bureau-columns.ts), never from free text,
// so balances, limits, dates and "charge card" cannot create a delinquency.

import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type { ParsedAccount, ParsedAccountBureau, ParsedCreditData, ParsedInquiry } from './pdf-parser';
import type { StandardizedConsumerProfile } from './metro2-mapping';
import { parseReportDate } from './report-date';
import {
  BUREAUS,
  buildBureauAccount,
  bureauForLabel,
  cleanValue,
  fieldForLabel,
  negativeItemsFor,
  scoresFromText,
  summarize,
  type BureauField,
  type BureauValues,
} from './bureau-columns';

const TRADELINE = [
  '.account-item', '.tradeline-item', '.account-card', 'table.tradeline',
  '[class*="accountItem"]', '[class*="tradelineRow"]', '[class*="accountCard"]',
].join(', ');
const CREDITOR = '.creditor, .account-name, [class*="creditorName"], [class*="companyName"]';
// Card layouts mark each field with a class instead of a label row.
const FIELD_CLASSES: Array<[BureauField, string]> = [
  ['accountNumber', '.acct-number, [class*="accountNumber"], [class*="acctNum"]'],
  ['accountType', '.acct-type, [class*="accountType"]'],
  ['accountStatus', '.acct-status, [class*="accountStatus"]'],
  ['paymentStatus', '.pay-status, .payment-status, [class*="paymentStatus"]'],
  ['balance', '.balance-amount, [class*="currentBalance"]'],
  ['creditLimit', '.credit-limit, [class*="creditLimit"]'],
  ['highCredit', '.high-credit, [class*="highCredit"]'],
  ['pastDue', '.past-due, [class*="pastDue"]'],
  ['dateOpened', '.date-opened, [class*="dateOpened"], [class*="openDate"]'],
  ['dateReported', '.date-reported, [class*="lastReported"]'],
  ['dateOfLastActivity', '.last-activity, [class*="lastActivity"]'],
  ['dateOfFirstDelinquency', '.dofd, [class*="firstDelinquency"]'],
  ['removalDate', '.removal-date, [class*="removalDate"]'],
  ['originalCreditor', '.original-creditor, [class*="originalCreditor"]'],
];
const SCORE_CARD = '.score-card, .credit-score-card, [class*="scoreCard"], .sc-score';
const PROFILE = '.profile-section, .consumer-profile, [class*="personalInfo"]';
const INQUIRIES = '.inquiry-container, [class*="inquiries"]';

export function parseSmartCreditReport(html: string): ParsedCreditData {
  const $ = cheerio.load(html);
  const text = $.root().text();
  const warnings = { unresolvedStatusRows: 0 };
  const accounts = extractSCAccounts($, warnings);
  return {
    // A status row that could not be tied to its bureaus must not leave an account looking clean:
    // mark the parse low confidence so the import review gate holds it for staff.
    ...(warnings.unresolvedStatusRows
      ? { detectedSource: { source: 'smartcredit' as const, confidence: 'low' as const, signatures: ['html:misaligned-rows'] } }
      : {}),
    scores: extractSCScores($, text),
    accounts,
    negativeItems: negativeItemsFor(accounts),
    inquiries: extractSCInquiries($),
    summary: summarize(accounts),
    rawText: text,
    consumerProfile: extractSCConsumerProfile($, text),
  } as ParsedCreditData & { consumerProfile: StandardizedConsumerProfile };
}

/** Tradeline containers, outermost only (a matching child inside a matching card is the same tradeline). */
function tradelineElements($: cheerio.CheerioAPI): Element[] {
  const all = $(TRADELINE).toArray() as Element[];
  return all.filter((el) => !$(el).parents(TRADELINE).length);
}

export function extractSCAccounts($: cheerio.CheerioAPI, warnings: { unresolvedStatusRows: number } = { unresolvedStatusRows: 0 }): ParsedAccount[] {
  const accounts: ParsedAccount[] = [];
  tradelineElements($).forEach((el, index) => {
    const container = $(el);
    const creditorName = creditorNameOf($, container);
    if (!creditorName) return;
    const tradelineGroup = `smartcredit-${index + 1}`;
    const columns = readBureauColumns($, container, warnings);
    for (const bureau of BUREAUS) {
      const values = columns[bureau];
      if (!values) continue;
      const account = buildBureauAccount({ creditorName, bureau, values, tradelineGroup, sourceText: container.text().replace(/\s+/g, ' ').trim() });
      if (account) accounts.push(account);
    }
  });
  return accounts;
}

function creditorNameOf($: cheerio.CheerioAPI, container: cheerio.Cheerio<AnyNode>): string | undefined {
  const named = cleanValue(container.find(CREDITOR).first().text())
    ?? cleanValue(container.find('h2, h3, h4, caption, .title, strong, b').first().text());
  if (!named || named.length < 2 || named.length > 100) return undefined;
  return named;
}

/**
 * Reads label rows into one value set per bureau. Supports a three-bureau table
 * (header row naming the bureaus, then "Label | TU | EX | EQ" rows) and single-bureau
 * label/value blocks inside a [data-bureau] section.
 */
export function readBureauColumns(
  $: cheerio.CheerioAPI,
  container: cheerio.Cheerio<AnyNode>,
  warnings: { unresolvedStatusRows: number } = { unresolvedStatusRows: 0 },
): Partial<Record<ParsedAccountBureau, BureauValues>> {
  const result: Partial<Record<ParsedAccountBureau, BureauValues>> = {};
  let headerBureaus: Array<ParsedAccountBureau | undefined> | undefined;

  container.find('tr').each((_, row) => {
    const physical = $(row).children('th, td').toArray() as Element[];
    const cells = physical.map((cell) => $(cell).text().replace(/\s+/g, ' ').trim());
    if (cells.length < 2) return;
    // One entry per logical column. A cell spanning several columns cannot be tied to one bureau
    // (it may be one shared value or a merged blank), so its columns are undefined and no bureau gets it.
    const columns = logicalColumns($, physical, cells);
    const bureaus = columns.slice(1).map((cell) => (cell === undefined ? undefined : bureauForLabel(cell)));
    if (bureaus.some(Boolean) && !fieldForLabel(cells[0])) {
      headerBureaus = bureaus;
      return;
    }
    const field = fieldForLabel(cells[0]);
    if (!field) return;
    if (headerBureaus) {
      const statusRow = field === 'accountStatus' || field === 'paymentStatus';
      // A row that does not line up with the header is skipped rather than guessed.
      if (columns.length !== headerBureaus.length + 1) {
        if (statusRow) warnings.unresolvedStatusRows += 1;
        return;
      }
      // A spanning status cell is given to no bureau; those bureaus' status is unknown, not clean.
      if (statusRow && columns.slice(1).some((cell) => cell === undefined)) warnings.unresolvedStatusRows += 1;
      headerBureaus.forEach((bureau, i) => {
        const value = cleanValue(columns[i + 1]);
        if (bureau && value) (result[bureau] ??= {})[field] ??= value;
      });
      return;
    }
    // A two-cell row without a header belongs to the bureau section around it, if any.
    const bureau = bureauOfSection($, row as Element);
    const value = cleanValue(cells[1]);
    if (bureau && value && cells.length === 2) (result[bureau] ??= {})[field] ??= value;
  });

  // Class-marked fields in a card that sits inside a bureau section.
  const cardBureau = bureauOfSection($, container.get(0) as Element);
  if (cardBureau) {
    for (const [field, selector] of FIELD_CLASSES) {
      const value = cleanValue(container.find(selector).first().text());
      if (value) (result[cardBureau] ??= {})[field] ??= value;
    }
  }

  // Definition lists: <dt>Label</dt><dd>Value</dd>, inside a bureau section.
  container.find('dt').each((_, dt) => {
    const field = fieldForLabel($(dt).text());
    const value = cleanValue($(dt).next('dd').text());
    const bureau = bureauOfSection($, dt as Element);
    if (field && value && bureau) (result[bureau] ??= {})[field] ??= value;
  });
  return result;
}

const MAX_COLSPAN = 3;

/** Expands each cell by its colspan (at most 3); the columns of a spanning cell are undefined. */
function logicalColumns($: cheerio.CheerioAPI, physical: Element[], cells: string[]): Array<string | undefined> {
  return physical.flatMap((cell, i) => {
    const span = Math.min(Math.max(parseInt($(cell).attr('colspan') ?? '1', 10) || 1, 1), MAX_COLSPAN);
    return span === 1 ? [cells[i]] : Array.from({ length: span }, () => undefined);
  });
}

function bureauOfSection($: cheerio.CheerioAPI, el: Element): ParsedAccountBureau | undefined {
  const attr = $(el).closest('[data-bureau]').attr('data-bureau');
  return attr ? bureauForLabel(attr) : undefined;
}

const SCORE_VALUE = '.score-value, .score-num, [class*="scoreValue"]';
const inScoreRange = (value: number) => value >= 300 && value <= 850;

// A whole phone number (dotted, dashed, spaced or parenthesised, optional leading 1), bounded so it stays linear.
const PHONE_NUMBER = /(?<!\d)(?:\+?1[\s.-]{0,2})?(?:\(\d{3}\)|\d{3})[\s.-]{0,2}\d{3}[\s.-]{0,2}\d{4}(?!\d)/g;

/** The explicit score field first; only then the card text, skipping ranges such as "300-850". */
function cardScore(card: cheerio.Cheerio<AnyNode>): number | undefined {
  for (const field of card.find(SCORE_VALUE).toArray()) {
    const match = cheerio.load(field).root().text().match(/\b(\d{3})\b/);
    if (match && inScoreRange(parseInt(match[1], 10))) return parseInt(match[1], 10);
  }
  for (const match of card.text().replace(PHONE_NUMBER, ' ').matchAll(/(?<![\d(-])(\d{3})(?![\d)]|\s*-\s*\d)/g)) {
    if (inScoreRange(parseInt(match[1], 10))) return parseInt(match[1], 10);
  }
  return undefined;
}

function extractSCScores($: cheerio.CheerioAPI, text: string): ParsedCreditData['scores'] {
  const scores: ParsedCreditData['scores'] = {};
  $(SCORE_CARD).each((_, card) => {
    const el = $(card);
    const bureau = bureauForLabel(el.attr('data-bureau') ?? '')
      ?? BUREAUS.find((b) => new RegExp(`\\b${b}\\b`, 'i').test(el.text()));
    if (!bureau || scores[bureau] !== undefined) return;
    const value = cardScore(el);
    if (value !== undefined) scores[bureau] = value;
  });
  return { ...scoresFromText(text), ...scores };
}

function extractSCConsumerProfile($: cheerio.CheerioAPI, text: string): StandardizedConsumerProfile {
  const profile: StandardizedConsumerProfile = { names: [], addresses: [], employers: [] };
  $(PROFILE).each((_, section) => {
    $(section).find('.consumer-name, [class*="fullName"]').each((_, el) => {
      const bureau = bureauOfSection($, el as Element);
      const parts = $(el).text().trim().split(/\s+/);
      if (bureau && parts.length >= 2) {
        profile.names.push({
          firstName: parts[0],
          middleName: parts.length > 2 ? parts.slice(1, -1).join(' ') : undefined,
          lastName: parts[parts.length - 1],
          bureau,
        });
      }
    });
    $(section).find('.address-block, [class*="address"]').each((_, el) => {
      const bureau = bureauOfSection($, el as Element);
      // An address is short: cap the text and every gap so a hostile element cannot make the match super-linear.
      const match = $(el).text().trim().slice(0, 300).match(/([^\n]{1,100}?),\s*([^,\n]{1,60}),\s*([A-Z]{2})\s*(\d{5}(?:-\d{4})?)/i);
      if (bureau && match) {
        profile.addresses.push({ street: match[1].trim(), city: match[2].trim(), state: match[3].toUpperCase(), zipCode: match[4], bureau });
      }
    });
  });
  const ssn = text.match(/\b(?:SSN|Social\s*Security)[:\s#]*(?:XXX-XX-|\*{3}-\*{2}-)?(\d{4})\b/i);
  if (ssn) profile.ssnLast4 = ssn[1];
  const dob = text.match(/\b(?:DOB|Date\s*of\s*Birth)[:\s]*(\d{1,2}[/-]\d{1,2}[/-]\d{4})/i);
  if (dob) profile.dateOfBirth = parseReportDate(dob[1]);
  return profile;
}

function extractSCInquiries($: cheerio.CheerioAPI): ParsedInquiry[] {
  const inquiries: ParsedInquiry[] = [];
  $(INQUIRIES).find('.inquiry-item, [class*="inquiryRow"], tr').each((_, el) => {
    const cells = $(el).children('td').toArray().map((cell) => $(cell).text().trim());
    const elText = cells.length ? cells.join(' | ') : $(el).text().trim();
    const date = elText.match(/\b(\d{1,2}[/-]\d{1,2}[/-]\d{4})\b/);
    const name = cleanValue(cells[0] ?? elText.replace(date?.[0] ?? '', ''));
    if (!name || !date || fieldForLabel(name)) return;
    const bureau = cells.map(bureauForLabel).find(Boolean) ?? bureauOfSection($, el as Element);
    inquiries.push({ creditorName: name.slice(0, 100), inquiryDate: parseReportDate(date[1]), ...(bureau ? { bureau } : {}) });
  });
  return inquiries;
}
