import { COMPANY_NAME } from '@/lib/company';
import { OWNERSHIP_CLAIM_TYPES } from '@/lib/high-risk-claim-registry';
import { PERSONAL_IDENTIFIER_LINE } from '@/lib/letter-rendering/render-generated-letter';

export interface LetterLintItemContext {
  creditorName?: string;
  originalCreditor?: string;
  accountNumber?: string;
  amount?: number;
  bureau?: string;
}

export interface LetterLintContext {
  reasonCodes: string[];
  items: LetterLintItemContext[];
  identityTheftFlag?: boolean;
  /** The dispute names a creditor that cannot be read and nothing else names one, so creditors cannot be checked. */
  creditorUnverifiable?: boolean;
  /** The letter is addressed to a furnisher or collector, so it carries no bureau demand (ADR 0004). */
  nonBureau?: boolean;
  /** A debt-validation request, which may not say where the 30-day validation window stands. */
  debtValidation?: boolean;
  /** A bureau's words the letter quotes; they are not the letter's own voice. */
  quoted?: string[];
}

export type LintSeverity = 'block' | 'warn';

export interface LetterLintFinding {
  code: string;
  severity: LintSeverity;
  message: string;
}

export interface LetterLintResult {
  blocked: boolean;
  findings: LetterLintFinding[];
  /** @deprecated Use `blocked` instead. */
  passed: boolean;
  /** @deprecated Use `findings` instead. */
  reasons: string[];
}

const OWNERSHIP_DENIAL_PATTERN = /\b(not mine|not my account|does not belong to me|never opened|never authorized|fraudulent(?: account)?|unauthorized account)\b/i;
const NEVER_LATE_PATTERN = /\b(?:never late|never been late)\b/i;
const UNAUTHORIZED_INQUIRY_PATTERN = /\b(?:unauthorized inquiry|did not authorize this inquiry|did not apply for credit with this company or authorize this inquiry|without my authorization or permissible purpose|not authorized(?: this)? inquiry)\b/i;
const DIRECT_DISPUTE_PATTERN = /(?:FCRA\s*(?:Section|§|\x15)\s*623\(a\)\(8\)|15\s+U\.S\.C\.\s*(?:§|\x15)\s*1681s-2\(a\)\(8\))/i;
const DIRECT_DISPUTE_DEMAND_PATTERN = /\b(?:must|shall|required|duty to|obligated to|please investigate|investigate|reinvestigate)\b/i;
/** What db-encryption returns for a stored value it could not decrypt. */
const UNREADABLE_VALUE_PATTERN = /\[decryption-failed\]/i;
/** A note meant for staff, never for a recipient. */
const STAFF_WARNING_PATTERN = /\bwarning\s*:/i;
/** Requests and claims that belong to a bureau dispute under FCRA 611 or 623. */
const BUREAU_DEMAND_PATTERNS = [
  /(?:\bsection|§)\s*(?:611|623)\b/i,
  /\bFCRA\s*(?:§\s*)?(?:611|623)\b/i,
  /\b1681(?:i\b|s-2)/i,
  /\bre-?investigat/i,
  /\breasonable\s+investigation\b/i,
  /\bmethod\s+of\s+verification\b/i,
  /\b(?:demand(?:s|ing)?|require[ds]?)\b[^.\n]{0,60}\b(?:investigation|documented verification)\b/i,
  /\b(?:must|shall|required to|obligated to|demand(?:s|ing)?(?: that)?(?: you)?)\s+(?:\w+\s+){0,2}(?:investigate|verify|delete|remove)\b/i,
];

/**
 * Claims about the FDCPA validation window in a debt-validation letter: whether it is open depends on when the client
 * received the notice, which no letter may assert (the elapsed warning is for staff only). Judged per sentence, so
 * "never more than 30 days past due" and "please reply within 30 days of receiving this notice" stay allowed.
 */
const VALIDATION_WINDOW_PATTERNS = [
  /\b(?:validation|dispute)\s+(?:period|window)\b/i,
  /\b(?:30|thirty)[\s-]*day\s+(?:period|window)\b/i,
  /\breceived\s+(?:your|the)\s+(?:\w+\s+){0,2}?(?:notice|letter)\s+(?:on|dated)\b/i,
  /\b(?:(?:request|dispute)\s+is\s+timely|timely\s+(?:request|dispute))\b/i,
];
const COLLECTION_NOTICE_PATTERN = /\b(?:your|the|collection)\s+(?:\w+\s+){0,2}?notice\b/i;
const DAY_COUNT_PATTERN = /\b(?:within|more than|less than|fewer than|over|after)\s+(?:the\s+)?(?:\d+|thirty)[\s-]*days?\b/i;

const claimsValidationWindow = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).some(sentence =>
  VALIDATION_WINDOW_PATTERNS.some(pattern => pattern.test(sentence))
  || (COLLECTION_NOTICE_PATTERN.test(sentence) && DAY_COUNT_PATTERN.test(sentence)));

/**
 * A letter is the client's own, filed under the client's name: it never names this business or speaks for the client
 * as a representative. The patterns are narrow, so "your firm" and "on behalf of my late father" stay allowed.
 */
const COMPANY_VOICE_PATTERNS = [
  /\btop[\s-]*tier[\s-]+financial\b/i,
  // Singular only: "I lost my clients" is a sentence a client writes about their own business.
  /\b(?:my|our)\s+client\b/i,
  /\bour\s+(?:law\s+)?firm\b/i,
  /\bwe\s+(?:are\s+(?:writing|disputing)\s+on\s+behalf\b|have\s+been\s+(?:retained|hired|authori[sz]ed)\b)/i,
  /\bwe\s+represent\s+(?:the|our|this|the\s+above[- ]named)\s+(?:client|consumer|customer|account\s*holder|undersigned)\b/i,
  /\b(?:this\s+firm|our\s+(?:office|agency))\s+(?:represents|has\s+been\s+(?:retained|hired|authori[sz]ed))\b/i,
  /\bour\s+(?:company|office|agency|organi[sz]ation)\s+(?:is\s+)?(?:disput(?:es|ing)|writ(?:es|ing)|submit(?:s|ting))\b[^.\n]{0,60}\b(?:for|on\s+behalf\s+of)\s+(?:the|our|this)\s+(?:consumer|client|customer)\b/i,
  /\bon\s+behalf\s+of\s+(?:(?:the|our|my|this|above[- ]named|undersigned)\s+)*clients?\b/i,
  // "the consumer reporting agency" and a company called "Consumer ..." are not the person being written for.
  /\bon\s+behalf\s+of\s+(?:(?:the|our|my|this|above[- ]named|undersigned)\s+)+(?:consumer|customer)s?\b(?!\s+(?:reporting|credit|financial|protection|portfolio))/i,
];
/** Two capitalised words after "we represent" are a person's name; "we represent a household of four" is not. */
const REPRESENTS_A_PERSON = /\b[Ww]e\s+represent\s+[A-Z][a-z]+\s+[A-Z][a-z]+/;

const collapse = (text: string) => text.replace(/\s+/g, ' ').toLowerCase();

/** Whether the text is in the company's voice. A creditor's own name is taken out first, so it never counts. */
function speaksAsCompany(text: string, creditorNames: Array<string | undefined>, consumerName?: string, quoted: string[] = []): boolean {
  // A bureau's quoted words are not the letter's voice. The company's name is never excused, quoted or not.
  const voice = quoted.reduce((rest, words) => rest.split(`"${words.replace(/\s+/g, ' ')}"`).join(' '), text.replace(/\s+/g, ' '));
  if (collapse(text).includes(collapse(COMPANY_NAME))) return true;
  const names = creditorNames.map(name => collapse(name ?? '').trim()).filter(name => name.length > 2)
    .sort((a, b) => b.length - a.length);
  const own = names.reduce((rest, name) => rest.split(name).join(' '), collapse(voice));
  if (COMPANY_VOICE_PATTERNS.some(pattern => pattern.test(own))) return true;
  if (REPRESENTS_A_PERSON.test(voice)) return true;
  return Boolean(consumerName) && speaksFor(own, consumerName as string);
}

/** Speaking for the person who signs: by full name, or by title and surname. */
function speaksFor(text: string, consumerName: string): boolean {
  const name = collapse(consumerName).trim();
  const surname = name.split(' ').filter(part => !/^(?:jr|sr|ii|iii|iv)\.?$/.test(part)).pop() ?? name;
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const person = `(?:${escape(name)}|(?:mr|ms|mrs|mx|miss)\\.?\\s+(?:[\\w'-]+\\s+)?${escape(surname)})(?![\\w'-])`;
  return new RegExp(`\\b(?:on behalf of|(?:authori[sz]ed )?representative (?:of|for)|we represent) ${person}`).test(text);
}

/** The name in the header a rendered letter opens with, if the text has one. */
function headerName(letter: string): string | undefined {
  const first = letter.split('\n')[0].trim();
  return first && first.length <= 80 && !/[:.,]$|^re\b/i.test(first) ? first : undefined;
}

/** The block findings that apply to any text going into a letter, whether a whole letter or a note staff typed. */
export function lintLetterText(
  text: string,
  options: { nonBureau?: boolean; debtValidation?: boolean; creditorNames?: Array<string | undefined>; consumerName?: string; quoted?: string[] },
): LetterLintFinding[] {
  const findings: LetterLintFinding[] = [];
  if (speaksAsCompany(text, options.creditorNames ?? [], options.consumerName, options.quoted)) {
    findings.push({
      code: 'company_voice',
      severity: 'block',
      message: 'A letter is the client\'s own. It may not name the company or speak for the client, as in "my client", "on behalf of the client" or "our firm".',
    });
  }
  if (STAFF_WARNING_PATTERN.test(text)) {
    findings.push({ code: 'staff_warning', severity: 'block', message: 'Text carries a warning meant for staff. Remove it before it goes into a letter.' });
  }
  if (options.nonBureau && BUREAU_DEMAND_PATTERNS.some(pattern => pattern.test(text))) {
    findings.push({
      code: 'bureau_demand_to_non_bureau',
      severity: 'block',
      message: 'A furnisher or collector letter may not carry bureau demands or FCRA 611/623 claims.',
    });
  }
  if (options.debtValidation && claimsValidationWindow(text)) {
    findings.push({
      code: 'validation_window_claim',
      severity: 'block',
      message: 'A letter may not say or suggest whether the 30-day validation window is open or has passed.',
    });
  }
  return findings;
}

const IDENTITY_THEFT_PATTERN = /\b(identity theft|identity fraud|fraudulent account)\b/i;
const THREAT_LANGUAGE_PATTERN = /\b(statutory damages|punitive damages|legal action|lawsuit|sue|willful non-compliance)\b/i;
const ACCOUNT_NUMBER_PATTERN = /\*{2,}\d{4}/g;
const CREDITOR_LINE_PATTERN = /^Creditor Name:\s*(.+)$/gim;
const ORIGINAL_CREDITOR_LINE_PATTERN = /^Original Creditor:\s*(.+)$/gim;
const STATUTE_PATTERNS = [
  /15\s+U\.S\.C\.\s*§+\s*([\dA-Za-z\-]+(?:\([a-z0-9]+\))*)/gi,
  /FCRA\s*(?:Section|§)\s*([\dA-Za-z\-]+(?:\([a-z0-9]+\))*)/gi,
  // "FDCPA 15 U.S.C. § 1692g" cites 1692g, which the first pattern reads; "15" is the title, not a section.
  /FDCPA\s*(?:Section|§)?\s*(?!\d+\s+U\.S\.C)([\dA-Za-z\-]+(?:\([a-z0-9]+\))*)/gi,
];

const ALLOWED_STATUTE_TOKENS = new Set([
  '1681i',
  '1681g',
  '1681c',
  '1681c-2',
  '1681b',
  '1681e',
  '1681e(b)',
  '1681n',
  '1681o',
  '1681s-2',
  '611',
  '611(a)(1)',
  '611(a)(3)',
  '611(a)(5)(a)',
  '611(a)(6)(b)(iii)',
  '611(a)(5)(b)',
  '611(a)(7)',
  '607',
  '607(b)',
  '605',
  '605(a)',
  '605(a)(4)',
  '605(c)',
  '1681c(c)',
  '1681i(a)(7)',
  '1681s-2(a)(5)',
  '623(a)(5)',
  '609',
  '623',
  '623(a)(2)',
  '604',
  '1692e',
  '1692f',
  '1692g',
  '809',
  '809(b)',
]);

function normalizeToken(token: string): string {
  return token.replace(/\s+/g, '').toLowerCase();
}

function extractMatches(pattern: RegExp, text: string): string[] {
  const matches: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match[1]) {
      matches.push(match[1]);
    }
  }
  return matches;
}

export function lintGeneratedLetter(letter: string, context: LetterLintContext): LetterLintResult {
  const findings: LetterLintFinding[] = [];
  const normalizedReasonCodes = new Set(context.reasonCodes);

  if (UNREADABLE_VALUE_PATTERN.test(letter)) {
    findings.push({ code: 'unreadable_value', severity: 'block', message: 'A saved value in this letter could not be read. Check the account details before sending.' });
  }

  const inquiryAuthorizationOnly = UNAUTHORIZED_INQUIRY_PATTERN.test(letter) && !/\baccount\b/i.test(letter);
  if (OWNERSHIP_DENIAL_PATTERN.test(letter) && !inquiryAuthorizationOnly) {
    const allowed = OWNERSHIP_CLAIM_TYPES.some(code => normalizedReasonCodes.has(code));
    if (!allowed) {
      findings.push({
        code: 'ownership_denial',
        severity: 'block',
        message: 'Letter includes ownership-denial language without an approved ownership-related reason code.',
      });
    }
  }

  if (NEVER_LATE_PATTERN.test(letter) && !normalizedReasonCodes.has('never_late')) {
    findings.push({ code: 'unapproved_never_late', severity: 'block', message: 'Letter claims the account was never late without an approved never-late reason code.' });
  }
  if (UNAUTHORIZED_INQUIRY_PATTERN.test(letter) && !normalizedReasonCodes.has('unauthorized_inquiry')) {
    findings.push({ code: 'unapproved_unauthorized_inquiry', severity: 'block', message: 'Letter claims an inquiry was unauthorized without an approved reason code.' });
  }
  if (DIRECT_DISPUTE_PATTERN.test(letter) && DIRECT_DISPUTE_DEMAND_PATTERN.test(letter) && !/\bno duty to investigate\b|\bmay ignore\b/i.test(letter)) {
    findings.push({ code: 'direct_dispute_investigation_demand', severity: 'block', message: 'Letters prepared by this business may not demand a furnisher investigation under FCRA 623(a)(8).' });
  }

  if (IDENTITY_THEFT_PATTERN.test(letter) && !context.identityTheftFlag && !normalizedReasonCodes.has('identity_theft') && !normalizedReasonCodes.has('fraud')) {
    findings.push({
      code: 'undocumented_identity_theft',
      severity: 'block',
      message: 'Letter references identity theft or fraud without a documented identity-theft flag.',
    });
  }

  if (THREAT_LANGUAGE_PATTERN.test(letter)) {
    findings.push({
      code: 'threat_language',
      severity: 'warn',
      message: 'Letter includes threat or damages language. Review whether that language is appropriate for this dispute.',
    });
  }

  const citedTokens = STATUTE_PATTERNS.flatMap(pattern => extractMatches(pattern, letter));
  const invalidTokens = citedTokens.filter(token => !ALLOWED_STATUTE_TOKENS.has(normalizeToken(token)));
  if (invalidTokens.length > 0) {
    findings.push({
      code: 'statute_not_allowlisted',
      severity: 'warn',
      message: `Letter cites statutes outside the allowlist: ${[...new Set(invalidTokens)].join(', ')}`,
    });
  }

  if (context.nonBureau && letter.split('\n\n')[0].split('\n').some(line => PERSONAL_IDENTIFIER_LINE.test(line.trim()))) {
    findings.push({
      code: 'identifiers_to_company',
      severity: 'warn',
      message: 'The header gives this company the client\'s birth date or SSN digits, which only a bureau needs. Remove those lines.',
    });
  }

  // Enclosure names are file names, not claims the letter makes.
  findings.push(...lintLetterText(letter.split(/^Enclosures:\s*$/m)[0], {
    nonBureau: context.nonBureau,
    debtValidation: context.debtValidation,
    creditorNames: context.items.flatMap(item => [item.creditorName, item.originalCreditor]),
    consumerName: headerName(letter),
    quoted: context.quoted,
  }));

  if (context.creditorUnverifiable) {
    findings.push({
      code: 'creditor_unverifiable',
      severity: 'block',
      message: 'The creditor name stored for this dispute cannot be read, so creditor details in this letter cannot be checked. The dispute record must be repaired first.',
    });
  }

  const allowedAccountNumbers = new Set(
    context.items
      .map(item => item.accountNumber?.match(/(\d{4})$/)?.[1])
      .filter((value): value is string => Boolean(value))
      .map(last4 => `****${last4}`)
  );
  const mentionedAccountNumbers = letter.match(ACCOUNT_NUMBER_PATTERN) || [];
  const unexpectedAccountNumbers = mentionedAccountNumbers.filter(
    value => allowedAccountNumbers.size > 0 && !allowedAccountNumbers.has(value)
  );
  if (unexpectedAccountNumbers.length > 0) {
    findings.push({
      code: 'unknown_account_number',
      severity: 'block',
      message: `Letter references account numbers that do not match the source data: ${[...new Set(unexpectedAccountNumbers)].join(', ')}`,
    });
  }

  const allowedCreditorNames = new Set(
    context.items
      .flatMap(item => [item.creditorName, item.originalCreditor])
      .filter((value): value is string => Boolean(value))
      .map(value => value.trim().toLowerCase())
  );
  const mentionedCreditorNames = [
    ...extractMatches(CREDITOR_LINE_PATTERN, letter),
    ...extractMatches(ORIGINAL_CREDITOR_LINE_PATTERN, letter),
  ].map(value => value.trim().toLowerCase());
  const unexpectedCreditorNames = mentionedCreditorNames.filter(
    value => allowedCreditorNames.size > 0 && !allowedCreditorNames.has(value)
  );
  if (unexpectedCreditorNames.length > 0) {
    findings.push({
      code: 'unknown_creditor',
      severity: 'block',
      message: `Letter references creditor details that do not match the source data: ${[...new Set(unexpectedCreditorNames)].join(', ')}`,
    });
  }

  const blocked = findings.some(finding => finding.severity === 'block');
  return {
    blocked,
    findings,
    passed: !blocked,
    reasons: findings.map(finding => finding.message),
  };
}
