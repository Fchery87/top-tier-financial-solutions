import { formatDateOfBirth } from './letter-dates';
import type { LetterConsumerIdentity } from './types';

export interface GeneratedLetterRenderInput {
  /** Untrusted provider text, or a template body. Starts at the subject or salutation. */
  draftText: string;
  consumer: LetterConsumerIdentity;
  /** The letter date, from `formatLetterDate`. */
  renderedOn: string;
  recipientAddress: string;
  /** A creditor, furnisher or collector: it is given no birth date and no SSN digits, which only a bureau needs. */
  toCompany?: boolean;
}

const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December';
const WRITTEN_DATE = new RegExp(`^(${MONTHS})\\s+\\d{1,2},\\s+\\d{4}$`);
const NUMERIC_DATE = /^\d{1,2}\/\d{1,2}\/\d{4}$/;
const BODY_START = /^(re|subject)\s*:|^(to whom it may concern|dear\b)/i;
const CLOSING = /^(sincerely|respectfully|respectfully yours|respectfully submitted|regards|best regards|kind regards|thank you|yours truly),?$/i;
const PLACEHOLDER = /^\[[^\]\n]{1,60}\]$/;
/** "Sincerely, Jane Client" on one line. */
const CLOSING_WITH_NAME = /^(sincerely|respectfully|respectfully yours|respectfully submitted|regards|best regards|kind regards|yours truly),\s+[^.!?]{1,80}$/i;
/** What may follow a signature and is kept. */
const AFTER_SIGNATURE = /^(enclosures?\b|enclosed documents\b|encl\b|attachments?\b|cc\s*:|p\.?\s?s\b)/i;
/** A "label: value" line states a fact; it is not part of a signature. */
const LABELLED = /^[^:\n]{1,40}:\s*\S/;
/** The heading of a list of enclosures. */
const ENCLOSURE_HEADING = /^(?:enclosures?|enclosed documents|encl\.?|attachments?)\s*(?:\(\d+\))?\s*(?::.*)?$/i;
/** An internal label, which no letter prints. */
const ROUND_LABEL = /^\W*dispute round\b\W*\d/i;
/** How far into a draft a sender/recipient header can reach. */
const HEADER_SEARCH_LINES = 30;

function normalize(line: string): string {
  return line.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** The consumer block that opens every letter. */
export function formatConsumerHeader(consumer: LetterConsumerIdentity): string {
  const lines = [
    consumer.fullName,
    consumer.streetAddress,
    `${consumer.city}, ${consumer.state} ${consumer.zip}`,
  ];
  if (consumer.dateOfBirth) lines.push(`Date of Birth: ${formatDateOfBirth(consumer.dateOfBirth)}`);
  if (consumer.ssnLast4) lines.push(`SSN (last 4): XXX-XX-${consumer.ssnLast4}`);
  return lines.join('\n');
}

/** A short line that is not a sentence: a name, an address line, a date or a placeholder. */
function isHeaderLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (trimmed.length > 80) return false;
  const isSentence = /[.!?]$/.test(trimmed) && trimmed.split(/\s+/).length >= 5;
  return !isSentence;
}

/**
 * Drops the sender, date and recipient lines a provider writes despite being
 * told not to. Conservative: a header is removed only when every line before
 * the subject or salutation is a short non-sentence line; otherwise only
 * leading lines that exactly repeat what code renders are removed.
 */
function stripLeadingHeader(lines: string[], knownHeaderLines: Set<string>): string[] {
  const searchEnd = Math.min(lines.length, HEADER_SEARCH_LINES);
  const bodyStart = lines.slice(0, searchEnd).findIndex((line) => BODY_START.test(line.trim()));
  if (bodyStart >= 0 && lines.slice(0, bodyStart).every(isHeaderLine)) {
    return lines.slice(bodyStart);
  }

  let start = 0;
  while (start < lines.length) {
    const trimmed = lines[start].trim();
    const repeatsHeader = !trimmed
      || PLACEHOLDER.test(trimmed)
      || WRITTEN_DATE.test(trimmed)
      || NUMERIC_DATE.test(trimmed)
      || knownHeaderLines.has(normalize(trimmed));
    if (!repeatsHeader) break;
    start += 1;
  }
  return lines.slice(start);
}

/**
 * Signs the letter once, with the consumer's decrypted name. Whatever else a draft put in the signature (a second
 * name, a title, a company, a ruled line) is dropped, up to the next sentence, enclosure list, copy line or postscript.
 */
function signWithConsumerName(lines: string[], fullName: string): string[] {
  let closing = -1;
  lines.forEach((line, index) => {
    if (CLOSING.test(line.trim()) || CLOSING_WITH_NAME.test(line.trim())) closing = index;
  });
  if (closing === -1) return [...lines, '', 'Sincerely,', '', fullName];

  const word = CLOSING_WITH_NAME.exec(lines[closing].trim());
  const nameLine = lines.findIndex((line, index) => index > closing && line.trim() !== '');
  // The draft's own name (or placeholder) line keeps its place, so the spacing it chose is kept.
  const named = !word && nameLine !== -1
    && (normalize(lines[nameLine]) === normalize(fullName) || PLACEHOLDER.test(lines[nameLine].trim()));
  const signature = named
    ? [...lines.slice(0, nameLine), fullName]
    : [...lines.slice(0, closing), word ? `${word[1]},` : lines[closing], '', fullName];

  const found = lines.findIndex((line, index) => index > (named ? nameLine : closing)
    && (AFTER_SIGNATURE.test(line.trim()) || LABELLED.test(line) || !isHeaderLine(line)));
  return found === -1 ? signature : [...signature, '', ...lines.slice(found)];
}

/** A draft written for a company lists no enclosures of its own: only what staff attached goes with it. */
function withoutEnclosureList(lines: string[]): string[] {
  const start = lines.findIndex(line => ENCLOSURE_HEADING.test(line.trim()));
  return start === -1 ? lines : lines.slice(0, start);
}

/** Signs a rewritten body as the header names the consumer, as a generated letter is signed. */
export function signRewrittenBody(header: string, body: string, dropEnclosureList: boolean): string {
  const lines = body.replace(/\r\n/g, '\n').trim().split('\n');
  const signed = signWithConsumerName(dropEnclosureList ? withoutEnclosureList(lines) : lines, header.split('\n')[0]);
  return signed.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Assembles the delivered letter: consumer header, letter date, recipient,
 * then the body. The header is rendered by code from decrypted data and never
 * comes from the provider. It never adds claims, citations, or policy decisions.
 */
export function renderGeneratedLetter(input: GeneratedLetterRenderInput): string {
  const consumerHeader = formatConsumerHeader(input.consumer);
  const knownHeaderLines = new Set(
    [...consumerHeader.split('\n'), input.renderedOn, ...input.recipientAddress.split('\n')].map(normalize),
  );

  const draftLines = input.draftText.replace(/\r\n/g, '\n').trim().split('\n');
  const draftBody = stripLeadingHeader(draftLines, knownHeaderLines).filter((line) => !ROUND_LABEL.test(line.trim()));
  const ownBody = input.toCompany ? withoutEnclosureList(draftBody) : draftBody;
  const bodyLines = signWithConsumerName(ownBody, input.consumer.fullName)
    .filter((line) => !PLACEHOLDER.test(line.trim()));
  const body = bodyLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();

  const header = input.toCompany
    ? formatConsumerHeader({ ...input.consumer, dateOfBirth: undefined, ssnLast4: undefined })
    : consumerHeader;
  return `${header}\n\n${input.renderedOn}\n\n${input.recipientAddress.trim()}\n\n${body}`;
}

/**
 * Splits a letter produced by `renderGeneratedLetter` into its code-rendered
 * header (consumer, date, recipient) and its body, so the header can be kept
 * away from a provider. Returns null for a letter without that header.
 */
export function splitRenderedLetter(letter: string): { header: string; body: string } | null {
  const paragraphs = letter.split('\n\n');
  if (paragraphs.length < 4) return null;
  const [consumerBlock, dateLine, recipientBlock] = paragraphs;
  if (consumerBlock.split('\n').length < 3 || !WRITTEN_DATE.test(dateLine.trim()) || !recipientBlock.trim()) {
    return null;
  }
  return {
    header: paragraphs.slice(0, 3).join('\n\n'),
    body: paragraphs.slice(3).join('\n\n'),
  };
}
