import { formatDateOfBirth } from './letter-dates';
import type { LetterConsumerIdentity } from './types';

export interface GeneratedLetterRenderInput {
  /** Untrusted provider text, or a template body. Starts at the subject or salutation. */
  draftText: string;
  /**
   * A template body holds staff text and is printed as written. A provider's draft has its round labels and its own
   * enclosure list taken out.
   */
  bodySource: 'draft' | 'template';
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
const SIGN_OFFS = 'sincerely|sincerely yours|yours sincerely|yours truly|truly yours|very truly yours|yours faithfully|faithfully yours|faithfully|very sincerely'
  + '|respectfully|respectfully yours|yours respectfully|very respectfully|respectfully submitted|cordially|warmly|best|best wishes|all the best'
  + '|regards|best regards|kind regards|warm regards|warmest regards|with regards|with respect';
// "Yours" and "thanks again" are also ordinary words, so they close a letter only with their comma.
const CLOSING = new RegExp(`^(?:(?:${SIGN_OFFS}),?|yours,)$`, 'i');
/** Thanks also close a letter, but only when nothing above does: a "Thank you" under a signature is not a second one. */
const THANKS = /^(?:(?:thank you|thanks|thank you again|many thanks|thank you for your (?:time|attention)(?: to this matter)?),?|thanks again,)$/i;
const PLACEHOLDER = /^\[[^\]\n]{1,60}\]$/;
/** "Sincerely, Jane Client" on one line. */
const CLOSING_WITH_NAME = new RegExp(`^(${SIGN_OFFS}),\\s+[^.!?]{1,80}$`, 'i');
/** What may follow a signature and is kept. */
const AFTER_SIGNATURE = /^(enclosures?\b|enclosed documents\b|encl\b|attachments?\b|cc\s*:|p\.?\s?s\b)/i;
/** A "label: value" line states a fact; it is not part of a signature. */
const LABELLED = /^[^:\n]{1,40}:\s*\S/;
/** The heading of a list of enclosures. */
const ENCLOSURE_HEADING = /^(?:enclosures?|enclosed documents|encl\.?|attachments?)\s*(?:\(\d+\))?\s*(?::.*)?$/i;
/** An enclosure heading with nothing else on its line, so nothing the letter says goes unchecked. */
export const isBareEnclosureHeading = (line: string) => /^[a-z. ]+(?:\(\d+\)\s*)?:?$/i.test(line) && ENCLOSURE_HEADING.test(line);
/** A bare internal label line, which no letter prints. A sentence that starts with the same words stays. */
const ROUND_LABEL = /^\W*dispute round\b\s*[:#-]?\s*\d+(?:\s*of\s*\d+)?\W*$/i;
const BULLET = /^\s*(?:[-*•–]|\d+[.)])\s+/;
/** The header lines only a bureau is given. */
export const PERSONAL_IDENTIFIER_LINE = /^(?:date of birth|ssn \(last 4\)):/i;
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

/** "Inc.", "L.L.C." or an initial: the full stop does not end a sentence. */
export const ABBREVIATION = /(?:^|\s)(?:[a-z]|l\.l\.[cp]|p\.[ac]|n\.a|inc|co|corp|ltd|llc|llp|esq|jr|sr|st|ave|rd|blvd|dept|ph\.?d|m\.?d|j\.?d)\.$/i;

/** A signer's title on its own line, such as "Authorized Representative." */
const TITLE = /^(?:(?:authorized|senior|credit|client|consumer|dispute|case|legal)\s+)*(?:representative|specialist|consultant|manager|agent|advocate|advisor)\.$/i;

/** A sentence, however short, so it is never dropped with a signature or an enclosure list. "Sample & Co." is not one. */
function isProse(line: string): boolean {
  const trimmed = line.trim();
  return !isHeaderLine(trimmed) || (/[.!?]$/.test(trimmed) && !ABBREVIATION.test(trimmed) && !TITLE.test(trimmed));
}

/** The consumer's name, or part of it: "Jane Sample.", "J. Sample" or "Jane." */
function isConsumerName(line: string, fullName: string): boolean {
  const words = (text: string) => normalize(text).replace(/[.,]/g, ' ').split(' ').filter(Boolean);
  const known = words(fullName);
  const written = words(line);
  return written.length > 0
    && written.every(word => known.some(name => name === word || (word.length === 1 && name.startsWith(word))));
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

/** A closing or heading as written without Markdown bold: "**Sincerely,**". */
const unbold = (line: string) => line.replace(/\*\*/g, '').trim();

const isSignOff = (line: string) => CLOSING.test(unbold(line)) || CLOSING_WITH_NAME.test(unbold(line));

/** The line that closes the letter: the last sign-off, or failing that the last thanks. */
function findClosing(lines: string[]): number {
  let signOff = -1;
  let thanks = -1;
  lines.forEach((line, index) => {
    if (isSignOff(line)) signOff = index;
    else if (THANKS.test(unbold(line))) thanks = index;
  });
  return signOff === -1 ? thanks : signOff;
}

/** Whether the text closes the letter. */
export function hasSignOff(text: string): boolean {
  return text.split('\n').some(isSignOff);
}

const FILE_NAME = /\.(?:pdf|png|jpe?g|docx?|txt)$/i;
/** A bullet item that reads as a request or statement rather than the name of an enclosed document. */
const BULLET_REQUEST = /^(?:please|kindly|must|shall|investigate|re-?investigate|delete|remove|verify|conduct|perform|provide|send|explain|respond|demand(?!\s+(?:letter|notice)\b))\b|^(?:open|begin|start|call|contact|correct|update|reply|complete|stop|cease|review)\s+(?:to\s+)?(?:an?|the|this|that|these|my|your|me|us|it)\b|^(?:i|you|we)(?:'[a-z]+)?\s|^(?:can|could|would|will)\s+you\b|^(?:my|our)\s+(?:firm|office|agency)\b|\b(?:my|our)\s+client\b|^warning\s*:|^note\s+(?:to|for)\s+staff\b/i;

/** Whether a line is a bare file name (e.g. "Receipt.pdf"). */
export const isEnclosureFileName = (line: string) => FILE_NAME.test(unbold(line));

/** Whether a line is a bulleted enclosure entry (not a sentence, request or statement written as a bullet). */
export function isEnclosureBullet(line: string): boolean {
  const text = unbold(line);
  if (!BULLET.test(text)) return false;
  const item = text.replace(BULLET, '').trim();
  if (!item) return false;
  if (FILE_NAME.test(item)) return true;
  if (/[.!?]$/.test(item) && !ABBREVIATION.test(item)) return false;
  return !BULLET_REQUEST.test(item);
}

/** The line after the last of an enclosure list's own lines. */
function enclosureListEnd(lines: string[], heading: number): number {
  let end = heading + 1;
  let gap = false;
  for (let index = heading + 1; index < lines.length; index += 1) {
    const text = unbold(lines[index]);
    if (!text) {
      gap = end > heading + 1;
      continue;
    }
    const listed = BULLET.test(text)
      ? isEnclosureBullet(text)
      : (!gap && !AFTER_SIGNATURE.test(text) && !isProse(text));
    if (!listed) break;
    end = index + 1;
  }
  return end;
}

/**
 * Separates the enclosure list under the closing from everything else, taking only the list's own lines, so a copy line
 * or postscript after it stays. A heading above the closing is part of what the letter says. With no closing, only a
 * list that runs to the end is one.
 */
function takeEnclosureList(lines: string[]): { rest: string[]; list: string[] } {
  const closing = findClosing(lines);
  const rest: string[] = [];
  const list: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (index > closing && ENCLOSURE_HEADING.test(unbold(lines[index]))) {
      const end = enclosureListEnd(lines, index);
      if (closing !== -1 || lines.slice(end).every(line => !line.trim())) {
        list.push(...lines.slice(index, end));
        index = end - 1;
        continue;
      }
    }
    rest.push(lines[index]);
  }
  return { rest, list };
}

/**
 * Signs the letter once, with the consumer's decrypted name. Whatever else a draft put in the signature (a second
 * name, a title, a company, a ruled line) is dropped, up to the next sentence, enclosure list, copy line or postscript.
 */
function signWithConsumerName(lines: string[], fullName: string): string[] {
  const closing = findClosing(lines);
  if (closing === -1) return [...lines, '', 'Sincerely,', '', fullName];

  // A letter is plain text, so a bold closing is written without its asterisks.
  const closingLine = unbold(lines[closing]);
  const word = CLOSING_WITH_NAME.exec(closingLine);
  const nameLine = lines.findIndex((line, index) => index > closing && line.trim() !== '');
  // The draft's own name (or placeholder) line keeps its place, so the spacing it chose is kept.
  const named = !word && nameLine !== -1
    && (normalize(lines[nameLine]).replace(/\.$/, '') === normalize(fullName).replace(/\.$/, '') || PLACEHOLDER.test(lines[nameLine].trim()));
  const signature = named
    ? [...lines.slice(0, closing), closingLine, ...lines.slice(closing + 1, nameLine), fullName]
    : [...lines.slice(0, closing), word ? `${word[1]},` : closingLine, '', fullName];

  const found = lines.findIndex((line, index) => index > (named ? nameLine : closing)
    && (AFTER_SIGNATURE.test(unbold(line)) || LABELLED.test(line)
      || (isProse(line) && !isConsumerName(line, fullName))));
  return found === -1 ? signature : [...signature, '', ...lines.slice(found)];
}

const toLines = (text: string) => text.replace(/\r\n/g, '\n').trim().split('\n');
const toText = (lines: string[]) => lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();

/** Signs a rewritten body as the header names the consumer, as a generated letter is signed. */
export function signRewrittenBody(header: string, body: string): string {
  const lines = toLines(body);
  const fullName = header.split('\n')[0];
  if (findClosing(lines) !== -1) return toText(signWithConsumerName(lines, fullName));
  // Unsigned: the signature goes above a list that ends the body, not under it.
  const { rest, list } = takeEnclosureList(lines);
  return toText([...signWithConsumerName(rest, fullName), '', ...list]);
}

/**
 * A rewrite changes wording, never what is enclosed: the result carries the enclosure list the letter had before it,
 * or none. A body whose list is already that one is returned untouched.
 */
export function keepEnclosureList(rewritten: string, stored: string): string {
  const before = takeEnclosureList(toLines(stored)).list;
  const after = takeEnclosureList(toLines(rewritten));
  if (toText(after.list) === toText(before)) return rewritten;
  return toText(before.length ? [...after.rest, '', ...before] : after.rest);
}

/** Takes the birth date and SSN lines out of a letter's consumer block, for a letter to a company. */
export function dropPersonalIdentifiers(letter: string): string {
  const [consumerBlock, ...paragraphs] = letter.split('\n\n');
  const kept = consumerBlock.split('\n').filter(line => !PERSONAL_IDENTIFIER_LINE.test(line.trim()));
  return [kept.join('\n'), ...paragraphs].join('\n\n');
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

  const unheaded = stripLeadingHeader(toLines(input.draftText), knownHeaderLines);
  const written = input.bodySource === 'template'
    ? unheaded
    : takeEnclosureList(unheaded.filter((line) => !ROUND_LABEL.test(line.trim()))).rest;
  const body = toText(signWithConsumerName(written, input.consumer.fullName)
    .filter((line) => !PLACEHOLDER.test(line.trim())));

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
