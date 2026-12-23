import { assessMedicalDebt, isStateRuleCounselReviewed } from './medical-dispute-rules';
import { checkSingleTradeline } from './single-tradeline-checks';
import { daysUntilExpiration, getObsolescenceClock, type ObsolescenceClockConfidence } from './fcra-clock';
import { getLLMConfig, type LLMConfig } from './settings-service';
import { lintGeneratedLetter, lintLetterText } from './letter-lint';
import { typedStaffText } from './letter-rendering/staff-text';
import type { Selection } from './letter-library-selector';
import { logServerEvent } from '@/lib/server-logger';
import { renderGeneratedLetter as renderGeneratedLetterDeterministically } from './letter-rendering/render-generated-letter';
import { buildDisputeLetterPrompt } from './letter-rendering/build-dispute-letter-prompt';
import { getNonBureauReasonDescriptions, getPromptReasonDescriptions } from './letter-rendering/letter-prompt-data';
import { generateLetterDraft, LetterDraftError } from './letter-rendering/provider-adapter';
import type { LetterConsumerIdentity, LetterResponseFormat } from './letter-rendering/types';
import { buildMultiItemDisputeLetterPrompt } from './letter-rendering/build-multi-item-dispute-letter-prompt';
import { formatCalendarDate, formatLetterDate } from './letter-rendering/letter-dates';
import type { RecipientAddress } from './non-bureau-dispute';
import { requireBureauMailingAddress } from '@/lib/bureau-address';
import { buildNonBureauFallbackBody, nonBureauMethodologyFor, ReportedInfoTokenError, renderNonBureauRecipient, renderWithReportedInfo } from './letter-rendering/non-bureau-letter';
import { GENERIC_DRAFT_FEEDBACK, lintFeedbackForCodes, PLACEHOLDER_FEEDBACK } from './letter-rendering/lint-feedback';
import { chooseBureauLetterTemplate, type BureauLetterFacts, type BureauLetterTemplate } from './bureau-letter-templates';

export { renderGeneratedLetter } from './letter-rendering/render-generated-letter';
export { buildDisputeLetterPrompt } from './letter-rendering/build-dispute-letter-prompt';
export { REASON_CODE_DESCRIPTIONS } from './letter-rendering/letter-prompt-data';

export async function generateWithLLM(prompt: string, config: LLMConfig, responseFormat: LetterResponseFormat): Promise<string> {
  return generateLetterDraft({ prompt, config, responseFormat });
}

/**
 * Why a letter request fell back to the deterministic template:
 * - missing_api_key: no provider key is configured
 * - configuration: the provider configuration is unusable
 * - truncated: the provider stopped at its token limit
 * - empty_response: the provider returned no text
 * - provider_error: the provider call failed
 * - lint_failed: the AI draft failed deterministic output linting
 */
export type LetterFallbackReason =
  | 'missing_api_key'
  | 'configuration'
  | 'truncated'
  | 'empty_response'
  | 'provider_error'
  | 'lint_failed';

/** `template` was asked for; `template_fallback` stands in for a failed AI draft. */
export type LetterGenerationSource = 'ai' | 'template' | 'template_fallback';

export interface LetterGenerationResult {
  letter: string;
  source: LetterGenerationSource;
  failureReason?: LetterFallbackReason;
}

export class LetterLintBlockedError extends Error {
  readonly code = 'LETTER_LINT_BLOCKED';
  /** The blocking finding codes. The message carries only these: lint text quotes the letter and so its PII. */
  readonly findingCodes: readonly string[];
  constructor(message: string, findingCodes: readonly string[] = []) {
    super(message);
    this.name = 'LetterLintBlockedError';
    this.findingCodes = findingCodes;
  }
}

export class BureauTemplateRefusedError extends Error {
  readonly code = 'BUREAU_TEMPLATE_REFUSED';
  constructor(readonly missingFact: string) {
    super(`Bureau template requires recorded ${missingFact}.`);
    this.name = 'BureauTemplateRefusedError';
  }
}

function providerFailureReason(error: unknown): LetterFallbackReason {
  return error instanceof LetterDraftError ? error.reason : 'provider_error';
}

/**
 * Runs the provider then renders and lints its draft. Any failure falls back
 * to the deterministic template, and the result says so truthfully.
 */
async function renderWithFallback(options: {
  llmConfig: LLMConfig;
  buildPrompt: (feedback?: string) => string;
  render: (draft: string) => string;
  fallback: () => string;
  lint: (letter: string) => void;
  librarySelection?: Selection;
  recipientAddress?: RecipientAddress;
}): Promise<LetterGenerationResult> {
  const fallbackResult = (failureReason: LetterFallbackReason, error?: unknown): LetterGenerationResult => {
    logServerEvent({ level: failureReason === 'missing_api_key' ? 'warn' : 'error', event: 'server.lib.ai.letter.generator.template_fallback', error: error ?? failureReason });
    const letter = options.fallback();
    try {
      options.lint(letter);
    } catch (lintError) {
      throw new LetterLintBlockedError(lintError instanceof LetterLintBlockedError ? lintError.message : 'Deterministic fallback failed output linting.', lintError instanceof LetterLintBlockedError ? lintError.findingCodes : []);
    }
    return { letter, source: 'template_fallback', failureReason };
  };

  const result = await generateOrFallBack(options, fallbackResult);
  await recordLibraryUsage(options.librarySelection);
  return result;
}

/** Template mode: the deterministic letter, linted like any other. No provider configuration is read and none is called. */
function renderTemplate(fallback: () => string, lint: (letter: string) => void): LetterGenerationResult {
  const letter = fallback();
  lint(letter);
  return { letter, source: 'template' };
}

async function generateOrFallBack(
  options: { llmConfig: LLMConfig; buildPrompt: (feedback?: string) => string; render: (draft: string) => string; lint: (letter: string) => void },
  fallbackResult: (failureReason: LetterFallbackReason, error?: unknown) => LetterGenerationResult,
): Promise<LetterGenerationResult> {
  if (!options.llmConfig.apiKey) return fallbackResult('missing_api_key');

  let feedback: string | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let draft: string;
    try {
      draft = await generateWithLLM(options.buildPrompt(feedback), options.llmConfig, 'text');
    } catch (error) {
      return fallbackResult(providerFailureReason(error), error);
    }
    try {
      const letter = options.render(draft);
      options.lint(letter);
      return { letter, source: 'ai' };
    } catch (error) {
      if (attempt === 0) {
        // The letter being linted has the real values in it. Nothing from it or from the error text goes back to the
        // provider: the feedback is a fixed sentence per finding code.
        feedback = feedbackFor(error);
        continue;
      }
      return fallbackResult('lint_failed', error);
    }
  }
  return fallbackResult('lint_failed');
}

function feedbackFor(error: unknown): string {
  if (error instanceof LetterLintBlockedError) return lintFeedbackForCodes(error.findingCodes);
  if (error instanceof ReportedInfoTokenError) return PLACEHOLDER_FEEDBACK;
  return GENERIC_DRAFT_FEEDBACK;
}

/** The decrypted consumer a letter is from; see `loadLetterConsumerIdentity`. */
type ClientInfo = LetterConsumerIdentity;

interface NegativeItemInfo {
  id?: string;
  creditorName: string;
  originalCreditor?: string;
  accountNumber?: string;
  itemType: string;
  amount?: number;
  dateReported?: string;
  /** A personal-information value under dispute; it is not an account number and is never masked as one. */
  disputedValue?: string;
  /** What staff wrote about this item of a combined letter. Template mode only; it never reaches a provider. */
  instruction?: string;
  bureau: string;
  bureauTemplateFacts?: BureauLetterFacts;
}

interface EvidenceEnclosure {
  documentType: string;
  documentName: string;
}

interface GenerateLetterParams {
  disputeType: string;
  round: number;
  targetRecipient: 'bureau' | 'creditor' | 'collector' | 'furnisher' | 'cfpb';
  clientData: ClientInfo;
  itemData: NegativeItemInfo;
  reasonCodes: string[];
  customReason?: string;
  demandDeletion?: boolean;
  methodology?: string;
  metro2Violations?: string[];
  priorDisputeDate?: string;
  priorDisputeResult?: string;
  enclosures?: EvidenceEnclosure[];
  librarySelection?: Selection;
  recipientAddress?: RecipientAddress;
  /** The staff member chose the template: no provider is called. */
  templateOnly?: boolean;
  bureauTemplateFacts?: BureauLetterFacts;
}

async function recordLibraryUsage(selection?: Selection): Promise<void> {
  const libraryId = selection?.chosen?.id;
  if (!libraryId) return;

  await import('./letter-library-repo')
    .then(({ incrementLibraryUsage }) => incrementLibraryUsage(libraryId))
    .catch(error => logServerEvent({ level: 'error', event: 'server.lib.ai.letter.generator.error', error: error }));
}

function formatCurrency(cents: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);
}

function formatItemType(type: string): string {
  return type.split('_').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

/**
 * What goes with the letter. A bureau letter always lists the ID and proof of address the mail packet attaches; a
 * company letter lists only what staff attached, and has no section when that is nothing.
 */
function buildEnclosuresSection(targetRecipient: string, enclosures?: EvidenceEnclosure[]): string {
  const attached = enclosures ?? [];
  const lines = attached.map(e => `- ${e.documentName || e.documentType}`);
  if (!isNonBureauRecipient(targetRecipient)) {
    const standard: string[] = [];
    if (!attached.some(e => e.documentType === 'id_document')) standard.push('- Copy of government-issued identification');
    if (!attached.some(e => e.documentType === 'proof_of_address')) standard.push('- Proof of current address');
    lines.unshift(...standard);
  }
  return lines.length > 0 ? `Enclosures:\n${lines.join('\n')}` : '';
}

/** What a template says about the reason codes. An unknown code is left out: it may be free text. */
export function getReasonDescriptions(reasonCodes: string[]): string {
  return getPromptReasonDescriptions(reasonCodes);
}

function formatRecipientAddress(targetRecipient: GenerateLetterParams['targetRecipient'], bureau: string, creditorName: string, address?: RecipientAddress): string {
  if (targetRecipient === 'bureau') {
    return requireBureauMailingAddress(bureau);
  }
  return renderNonBureauRecipient(creditorName, address);
}

/** The template body; `renderLetter` adds the consumer header, date and recipient. */
function buildNeutralFallbackLetter(params: GenerateLetterParams): string {
  const reasonDescription = getReasonDescriptions(params.reasonCodes);
  const nonBureauMethodology = nonBureauMethodologyFor(params.targetRecipient, params.methodology);
  if (nonBureauMethodology) {
    return buildNonBureauFallbackBody({
      methodology: nonBureauMethodology,
      clientName: params.clientData.fullName,
      items: [params.itemData],
      reasonDescription: getNonBureauReasonDescriptions(params.reasonCodes, nonBureauMethodology),
      customReason: params.customReason,
    });
  }
  const metro2ViolationsRaw = params.metro2Violations && params.metro2Violations.length > 0
    ? params.metro2Violations.filter(Boolean)
    : [];
  const maskedAccountNumber = params.itemData.accountNumber
    ? `****${params.itemData.accountNumber.slice(-4)}`
    : '';
  const actionRequest = params.demandDeletion
    ? 'Because no timely response was received, please delete information that was not investigated and cannot be verified as accurate.'
    : params.targetRecipient !== 'bureau' && params.targetRecipient !== 'cfpb'
    ? 'Please review your reporting of this account and correct anything that is inaccurate or incomplete.'
    : params.round >= 3
    ? 'Please conduct a new reinvestigation that considers the information above, which my earlier disputes did not include, and send me the results in writing.'
    : params.round === 2
      ? 'Under FCRA Section 611(a)(7), please provide a description of the procedure used in the prior reinvestigation, including the business name, address, and telephone number of any furnisher you contacted.'
      : 'Please investigate the disputed information and confirm whether each reported detail is complete and accurate.';
  let metro2ViolationsText = '';
  if (metro2ViolationsRaw.length > 0) {
    metro2ViolationsText = `\nSPECIFIC REPORTING CONCERNS IDENTIFIED:\n${metro2ViolationsRaw.map((v, i) => `${i + 1}. ${v}`).join('\n')}`;
  }

  return `Re: FCRA Dispute - Request for Investigation and Verification
Account: ${params.itemData.creditorName}
${maskedAccountNumber ? `Account Number: ${maskedAccountNumber}` : ''}

To Whom It May Concern:

I am writing to dispute the accuracy and completeness of the account information listed below and to request a reasonable investigation under the Fair Credit Reporting Act.

DISPUTED ACCOUNT INFORMATION:
Creditor Name: ${params.itemData.creditorName}
${params.itemData.originalCreditor ? `Original Creditor: ${params.itemData.originalCreditor}` : ''}
${maskedAccountNumber ? `Account Number: ${maskedAccountNumber}` : ''}
${params.itemData.disputedValue ? `Reported information: ${params.itemData.disputedValue}` : ''}
Item Type: ${formatItemType(params.itemData.itemType)}
${params.itemData.amount ? `Reported Amount: ${formatCurrency(params.itemData.amount)}` : ''}
${params.itemData.dateReported ? `Date Reported: ${formatCalendarDate(params.itemData.dateReported)}` : ''}

REASON FOR DISPUTE:
${reasonDescription}

${params.customReason ? `Additional Information: ${params.customReason}` : ''}
${metro2ViolationsText}

REQUEST FOR REVIEW:
1. Investigate the disputed information with the furnisher or the records you maintain
2. Verify that the reported account details are complete and accurate
3. Provide a written response describing the results of your review
4. Correct or remove any information that cannot be verified as accurate

${actionRequest}

Please respond within the time allowed by the Fair Credit Reporting Act.

Sincerely,

${params.clientData.fullName}`;
}

function bureauTemplateBody(params: GenerateLetterParams): string {
  const facts = params.bureauTemplateFacts ?? {
    today: new Date().toISOString().slice(0, 10),
    itemLabel: `${params.itemData.creditorName} account`,
  };
  const choice = chooseBureauLetterTemplate(facts);
  if (params.round > 1 && !facts.earlierDispute && !(facts.earlierDisputes ?? []).some(dispute => dispute.target !== 'cfpb')) {
    throw new BureauTemplateRefusedError('bureau dispute history');
  }
  if ('missingFact' in choice) throw new BureauTemplateRefusedError(choice.missingFact);
  const item = params.itemData;
  const account = item.accountNumber ? `****${item.accountNumber.slice(-4)}` : '';
  const detail = item.disputedValue ? `The reported information is ${item.disputedValue}.` : 'The reported information is inaccurate or incomplete.';
  const specific = facts.wrongField
    ? `${facts.wrongField.field} is reported as ${facts.wrongField.reported}. The accurate information is ${facts.wrongField.accurate}.`
    : detail;
  const earlier = facts.earlierDispute?.date
    ? ` My earlier dispute was dated ${formatCalendarDate(facts.earlierDispute.date)}${facts.earlierDispute.trackingNumber ? ` and tracking number ${facts.earlierDispute.trackingNumber}.` : '.'}`
    : '';
  const paragraphs: Record<BureauLetterTemplate, string> = {
    first_dispute: `I am writing to dispute the accuracy and completeness of the ${item.creditorName} account reported by ${item.bureau}. ${specific}${params.customReason ? ` ${params.customReason}` : ''} Please investigate this account and correct or remove any information that cannot be verified as accurate.`,
    method_of_verification: `I am following up on my earlier dispute of the ${item.creditorName} account.${earlier} The account was reported as verified.${params.customReason ? ` ${params.customReason}` : ''} Please provide the description of the procedure used to verify the disputed information, including the furnisher's name, address, and telephone number, and correct or remove information that remains inaccurate.`,
    missed_deadline: `I am following up on my dispute of the ${item.creditorName} account.${earlier} The response deadline has passed without a response.${params.customReason ? ` ${params.customReason}` : ''} Please complete the required reinvestigation, correct or remove information that cannot be verified as accurate, and send me the results in writing.`,
    new_evidence: `I am submitting new information about the ${item.creditorName} account.${earlier} The earlier investigation did not consider the following new facts: ${(facts.newFacts ?? []).filter(Boolean).join('; ')}. Please conduct a new reinvestigation that considers these facts and correct or remove information that cannot be verified as accurate.`,
    frivolous_reply: `I am responding to the notice that my dispute of the ${item.creditorName} account was frivolous.${earlier} The stated reason was: ${facts.frivolousReason}.${params.customReason ? ` ${params.customReason}` : ''} The dispute identifies specific reported information and requests a reasonable investigation. Please review the dispute on its facts and send me the results in writing.`,
    obsolete_item: `The reporting period for the ${item.creditorName} account has ended. Please remove this obsolete account information from my credit report and send me written confirmation of the correction.`,
  };
  return `Re: FCRA Dispute - ${item.creditorName}${account ? ` (${account})` : ''}\n\nTo Whom It May Concern:\n\n${paragraphs[choice.template]}\n\nSincerely,\n\n${params.clientData.fullName}`;
}

/** Only the consumer's name reaches the provider; address, DOB and SSN are rendered by code. */
export function buildManualLetterPrompt(params: GenerateLetterParams): string {
  return buildDisputeLetterPrompt({
    ...params,
    clientData: { name: params.clientData.fullName },
    demandDeletion: params.demandDeletion || params.reasonCodes.includes('demand_deletion'),
  });
}

function buildLetterLintContext(params: GenerateLetterParams) {
  return {
    reasonCodes: params.reasonCodes,
    items: [{
      creditorName: params.itemData.creditorName,
      originalCreditor: params.itemData.originalCreditor,
      accountNumber: params.itemData.accountNumber,
      amount: params.itemData.amount,
      bureau: params.itemData.bureau,
    }],
    identityTheftFlag: params.reasonCodes.includes('identity_theft'),
    nonBureau: isNonBureauRecipient(params.targetRecipient),
    debtValidation: isDebtValidation(params),
  };
}

function isNonBureauRecipient(targetRecipient: string): boolean {
  return targetRecipient !== 'bureau' && targetRecipient !== 'cfpb';
}

/**
 * Checks what staff typed on its own, before any template or provider sees it, so nothing else the letter says can
 * excuse it.
 */
const isDebtValidation = (params: { targetRecipient: string; methodology?: string }) =>
  nonBureauMethodologyFor(params.targetRecipient, params.methodology) === 'debt_validation';

function assertStaffText(
  params: { targetRecipient: string; methodology?: string; clientData: ClientInfo },
  items: Array<{ creditorName: string; originalCreditor?: string }>,
  texts: Array<string | undefined>,
): void {
  const findings = lintLetterText(texts.filter(Boolean).join('\n'), { nonBureau: isNonBureauRecipient(params.targetRecipient), debtValidation: isDebtValidation(params),
    creditorNames: items.flatMap(item => [item.creditorName, item.originalCreditor]),
    consumerName: params.clientData.fullName,
  });
  if (findings.length === 0) return;
  const codes = findings.map(finding => finding.code);
  throw new LetterLintBlockedError(`Letter lint failed: ${codes.join(', ')}`, codes);
}

function buildMultiItemLetterLintContext(params: GenerateMultiItemLetterParams) {
  return {
    reasonCodes: params.reasonCodes,
    items: params.items.map(item => ({
      creditorName: item.creditorName,
      originalCreditor: item.originalCreditor,
      accountNumber: item.accountNumber,
      amount: item.amount,
      bureau: params.bureau,
    })),
    identityTheftFlag: params.reasonCodes.includes('identity_theft'),
    nonBureau: isNonBureauRecipient(params.targetRecipient),
    debtValidation: isDebtValidation(params),
  };
}

function assertLetterLint(letter: string, context: ReturnType<typeof buildLetterLintContext> | ReturnType<typeof buildMultiItemLetterLintContext>): void {
  const lintResult = lintGeneratedLetter(letter, context);
  if (lintResult.blocked) {
    const codes = lintResult.findings.filter(finding => finding.severity === 'block').map(finding => finding.code);
    // Finding messages quote the letter (names, numbers, personal values), so only the codes are kept.
    throw new LetterLintBlockedError(`Letter lint failed: ${codes.join(', ')}`, codes);
  }
}

export function safeParseJsonObject<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch?.[1]?.trim() || trimmed;
  const objectStart = candidate.indexOf('{');
  const objectEnd = candidate.lastIndexOf('}');
  if (objectStart === -1 || objectEnd === -1 || objectEnd <= objectStart) return null;

  const jsonSlice = candidate.slice(objectStart, objectEnd + 1);
  try {
    return JSON.parse(jsonSlice) as T;
  } catch {
    return null;
  }
}

function renderSingleItemLetter(body: string, params: GenerateLetterParams, bodySource: 'draft' | 'template'): string {
  const letter = renderGeneratedLetterDeterministically({
    draftText: body,
    bodySource,
    consumer: params.clientData,
    renderedOn: formatLetterDate(),
    recipientAddress: formatRecipientAddress(params.targetRecipient, params.itemData.bureau, params.itemData.creditorName, params.recipientAddress),
    toCompany: isNonBureauRecipient(params.targetRecipient),
  });
  return appendEnclosures(letter, params.targetRecipient, params.enclosures);
}

function appendEnclosures(letter: string, targetRecipient: string, enclosures?: EvidenceEnclosure[]): string {
  // The renderer dropped any list the draft wrote, so this is the only one a letter carries.
  const section = buildEnclosuresSection(targetRecipient, enclosures);
  return section ? `${letter.trimEnd()}\n\n${section}` : letter;
}

/**
 * Staff notes are free text that can repeat a reported personal value in any wording, which no token replacement can
 * catch. When the letter covers such a value they are left out of the provider prompt; the code-written template keeps them.
 */
function withoutNotesForProvider<T extends { customReason?: string }>(params: T, items: { disputedValue?: string }[]): T {
  return items.some(item => item.disputedValue) ? { ...params, customReason: undefined } : params;
}

export async function generateUniqueDisputeLetter(input: GenerateLetterParams): Promise<LetterGenerationResult> {
  const params = { ...input, customReason: typedStaffText(input.customReason) };
  assertStaffText(params, [params.itemData], [params.customReason]);
  if (params.templateOnly) {
    return renderTemplate(
      () => renderSingleItemLetter(params.targetRecipient === 'bureau' && params.bureauTemplateFacts ? bureauTemplateBody(params) : buildNeutralFallbackLetter(params), params, 'template'),
      (letter) => assertLetterLint(letter, buildLetterLintContext(params)),
    );
  }
  return renderWithFallback({
    llmConfig: await getLLMConfig(),
    buildPrompt: (feedback) => `${buildManualLetterPrompt(withoutNotesForProvider(params, [params.itemData]))}${feedback ? `\n\nLINT FEEDBACK\n${feedback}` : ''}`,
    // The provider only ever sees a placeholder for a disputed personal value. The draft is rendered first (which can
    // drop text such as a model-written Enclosures section), then the placeholders that remain are checked and filled.
    render: (draft) => renderWithReportedInfo(draft, [params.itemData.disputedValue], tagged => renderSingleItemLetter(tagged, params, 'draft')),
    fallback: () => renderSingleItemLetter(buildNeutralFallbackLetter(params), params, 'template'),
    lint: (letter) => assertLetterLint(letter, buildLetterLintContext(params)),
    librarySelection: params.librarySelection,
  });
}

// The list lives in a client/server-safe module so the Dispute-this panel and routes can share it.
export { DISPUTE_REASON_CODES } from './dispute-reason-codes';

// Multi-item letter generation for combined disputes
interface GenerateMultiItemLetterParams {
  disputeType: string;
  round: number;
  targetRecipient: 'bureau' | 'creditor' | 'collector' | 'furnisher' | 'cfpb';
  clientData: ClientInfo;
  items: NegativeItemInfo[];
  bureau: string;
  reasonCodes: string[];
  customReason?: string;
  methodology?: string;
  metro2Violations?: string[];
  enclosures?: EvidenceEnclosure[];
  librarySelection?: Selection;
  recipientAddress?: RecipientAddress;
  templateOnly?: boolean;
  bureauTemplateFactsByItem?: Record<string, BureauLetterFacts>;
}

export async function generateMultiItemDisputeLetter(input: GenerateMultiItemLetterParams): Promise<LetterGenerationResult> {
  const params = {
    ...input,
    customReason: typedStaffText(input.customReason),
    items: input.items.map(item => ({ ...item, instruction: typedStaffText(item.instruction) })),
  };
  assertStaffText(params, params.items, [params.customReason, ...params.items.map(item => item.instruction)]);
  if (params.templateOnly) {
    return renderTemplate(
      () => renderMultiItemLetter(params.targetRecipient === 'bureau' && Object.keys(params.bureauTemplateFactsByItem ?? {}).length > 0 ? generateMultiItemBureauTemplateLetter(params) : generateMultiItemFallbackLetter(params), params, 'template'),
      (letter) => assertLetterLint(letter, buildMultiItemLetterLintContext(params)),
    );
  }
  return renderWithFallback({
    llmConfig: await getLLMConfig(),
    buildPrompt: (feedback) => `${buildMultiItemDisputeLetterPrompt({ ...withoutNotesForProvider(params, params.items), clientData: { name: params.clientData.fullName } })}${feedback ? `\n\nLINT FEEDBACK\n${feedback}` : ''}`,
    render: (draft) => renderWithReportedInfo(draft, params.items.map(item => item.disputedValue), tagged => renderMultiItemLetter(tagged, params, 'draft')),
    fallback: () => renderMultiItemLetter(generateMultiItemFallbackLetter(params), params, 'template'),
    lint: (letter) => assertLetterLint(letter, buildMultiItemLetterLintContext(params)),
    librarySelection: params.librarySelection,
  });
}

function generateMultiItemBureauTemplateLetter(params: GenerateMultiItemLetterParams): string {
  const itemSections = params.items.map(item => {
    const facts = item.id ? params.bureauTemplateFactsByItem?.[item.id] : undefined;
    const resolvedFacts = facts ?? {
      today: new Date().toISOString().slice(0, 10),
      itemLabel: `${item.creditorName} account`,
    };
    const choice = chooseBureauLetterTemplate(resolvedFacts);
    if (params.round > 1 && !resolvedFacts.earlierDispute && !(resolvedFacts.earlierDisputes ?? []).some(dispute => dispute.target !== 'cfpb')) {
      throw new BureauTemplateRefusedError(`bureau dispute history for ${item.creditorName}`);
    }
    if ('missingFact' in choice) throw new BureauTemplateRefusedError(`${choice.missingFact} for ${item.creditorName}`);
    const account = item.accountNumber ? ` (****${item.accountNumber.slice(-4)})` : '';
    const wrongField = resolvedFacts.wrongField;
    const detail = wrongField
      ? `${wrongField.field} is reported as ${wrongField.reported}. The accurate information is ${wrongField.accurate}.`
      : item.disputedValue ? `Reported information: ${item.disputedValue}.` : 'The reported information is inaccurate or incomplete.';
    const earlier = resolvedFacts.earlierDispute?.date
      ? ` Earlier dispute date: ${formatCalendarDate(resolvedFacts.earlierDispute.date)}${resolvedFacts.earlierDispute.trackingNumber ? `; tracking number: ${resolvedFacts.earlierDispute.trackingNumber}.` : '.'}`
      : '';
    const content: Record<BureauLetterTemplate, string> = {
      first_dispute: `I am disputing the accuracy and completeness of this account. ${detail} Please investigate and correct or remove anything that cannot be verified as accurate.`,
      method_of_verification: `I am following up on my earlier dispute.${earlier} Please provide the procedure used to verify this information, including the furnisher's name, address, and telephone number, and correct any information that remains inaccurate.`,
      missed_deadline: `The response deadline for my earlier dispute has passed${earlier}. Please complete the required reinvestigation, correct or remove information that cannot be verified, and send the results in writing.`,
      new_evidence: `I am submitting new information about this account${earlier}. New facts: ${(resolvedFacts.newFacts ?? []).filter(Boolean).join('; ')}. Please conduct a new reinvestigation that considers these facts.`,
      frivolous_reply: `I am responding to the frivolous-dispute notice${earlier}. The bureau's stated reason was: ${resolvedFacts.frivolousReason}. Please review the dispute on its facts and send the results in writing.`,
      obsolete_item: 'The reporting period for this account has ended. Please remove this obsolete information and send written confirmation.',
    };
    return `ACCOUNT: ${item.creditorName}${account}\nTemplate: ${choice.template}\n${content[choice.template]}\n${detail}${item.instruction ? `\n${item.instruction}` : ''}`;
  }).join('\n\n');
  return `Re: FCRA Dispute - Multiple Accounts\n\nTo Whom It May Concern:\n\nI am writing to dispute the following account information. ${params.customReason ? `${params.customReason} ` : ''}Please investigate each account separately and correct or remove information that cannot be verified as accurate.\n\n${itemSections}\n\nPlease send me the results in writing.\n\nSincerely,\n\n${params.clientData.fullName}`;
}

function multiItemRecipientAddress(params: GenerateMultiItemLetterParams): string {
  return params.targetRecipient === 'bureau'
    ? requireBureauMailingAddress(params.bureau)
    : renderNonBureauRecipient(params.items[0]?.creditorName ?? 'Credit Dispute Department', params.recipientAddress);
}

function renderMultiItemLetter(body: string, params: GenerateMultiItemLetterParams, bodySource: 'draft' | 'template'): string {
  const letter = renderGeneratedLetterDeterministically({
    draftText: body,
    bodySource,
    consumer: params.clientData,
    renderedOn: formatLetterDate(),
    recipientAddress: multiItemRecipientAddress(params),
    toCompany: isNonBureauRecipient(params.targetRecipient),
  });
  return appendEnclosures(letter, params.targetRecipient, params.enclosures);
}

/** The template body; `renderMultiItemLetter` adds the consumer header, date and recipient. */
function generateMultiItemFallbackLetter(params: GenerateMultiItemLetterParams): string {
  const reasonDescription = getReasonDescriptions(params.reasonCodes);
  const nonBureauMethodology = nonBureauMethodologyFor(params.targetRecipient, params.methodology);
  if (nonBureauMethodology) {
    return buildNonBureauFallbackBody({
      methodology: nonBureauMethodology,
      clientName: params.clientData.fullName,
      items: params.items,
      reasonDescription: getNonBureauReasonDescriptions(params.reasonCodes, nonBureauMethodology),
      customReason: [params.customReason, ...params.items.map(item => item.instruction)].filter(Boolean).join('\n'),
    });
  }
  const metro2ViolationsRaw = params.metro2Violations && params.metro2Violations.length > 0 
    ? params.metro2Violations.filter(Boolean) 
    : [];
  const itemsSection = params.items.map((item, index) => {
    const maskedAccountNumber = item.accountNumber ? `****${item.accountNumber.slice(-4)}` : '';
    return `
ACCOUNT ${index + 1}:
Creditor Name: ${item.creditorName}
${item.originalCreditor ? `Original Creditor: ${item.originalCreditor}` : ''}
${maskedAccountNumber ? `Account Number: ${maskedAccountNumber}` : ''}
${item.disputedValue ? `Reported information: ${item.disputedValue}` : ''}
Item Type: ${formatItemType(item.itemType)}
${item.amount ? `Reported Amount: ${formatCurrency(item.amount)}` : ''}
${item.dateReported ? `Date Reported: ${formatCalendarDate(item.dateReported)}` : ''}${item.instruction ? `\nDetails: ${item.instruction}` : ''}`;
  }).join('\n');
  const creditorList = params.items.map(item => item.creditorName).join(', ');
  let metro2ViolationsText = '';
  if (metro2ViolationsRaw.length > 0) {
    metro2ViolationsText = `\nSPECIFIC REPORTING CONCERNS IDENTIFIED:\n${metro2ViolationsRaw.map((v, i) => `${i + 1}. ${v}`).join('\n')}`;
  }
  return `Re: FCRA Dispute - Request for Investigation and Verification of Multiple Accounts
Disputed Accounts: ${creditorList}
Number of Accounts: ${params.items.length}

To Whom It May Concern:

I am writing to dispute the accuracy and completeness of the following account information and to request a reasonable investigation under the Fair Credit Reporting Act.

DISPUTED ACCOUNTS:
${itemsSection}

REASON FOR DISPUTE (APPLIES TO ALL ACCOUNTS):
${reasonDescription}

${params.customReason ? `Additional Information: ${params.customReason}` : ''}
${metro2ViolationsText}

REQUEST FOR REVIEW:
1. Investigate each disputed account with the furnisher or the records you maintain
2. Verify that the reported account details are complete and accurate
3. Provide a written response describing the results of your review for each account
4. Correct or remove any information that cannot be verified as accurate

If this letter follows a prior dispute, please also provide the method of verification used in the earlier investigation.

Please respond within the time allowed by the Fair Credit Reporting Act.

Sincerely,

${params.clientData.fullName}`;
}

// ============================================
// AI ITEM ANALYSIS - Auto-determine dispute strategy
// ============================================

export interface ItemAnalysisResult {
  itemId: string;
  creditorName: string;
  itemType: string;
  suggestedMethodology: string;
  autoReasonCodes: string[];
  metro2Violations: string[];
  fcraIssues: string[];
  confidence: number;
  analysisNotes: string;
  /** Interpretive findings: held for staff review, never added to a letter automatically. */
  interpretiveFindings: string[];
}

interface AnalyzeItemParams {
  id: string;
  creditorName: string;
  originalCreditor?: string | null;
  itemType: string;
  amount?: number | null;
  dateReported?: string | null;
  dateOfLastActivity?: string | null;
  dateOfFirstDelinquency?: string | null;
  bureauStatedRemovalDate?: string | null;
  bureau?: string | null;
  riskSeverity?: string | null;
  // Metro 2 relevant fields from credit account
  accountStatus?: string | null; // 'open' | 'closed' | 'collection' | 'charge_off' | 'paid'
  accountType?: string | null; // 'credit_card' | 'auto_loan' | 'mortgage' | 'collection' | etc.
  currentBalance?: number | null;
  creditLimit?: number | null;
  highCredit?: number | null;
  pastDueAmount?: number | null;
  chargeOffAmount?: number | null;
  paymentStatus?: string | null; // 'current' | '30_days_late' | '60_days_late' | etc.
  paymentHistory?: Record<string, string> | null;
  paymentHistoryGrid?: Record<string, string> | null;
  dateOpened?: string | null;
  remarks?: string | null;
  monthlyPayment?: number | null;
  dateOfLastPayment?: string | null;
  /** The Client's current state of residence, for Medical Debt State Rules. */
  clientState?: string | null;
  counselReviewed?: boolean;
}

const OBSOLESCENCE_SOURCE_LABELS: Record<ObsolescenceClockConfidence, string> = {
  bureau_removal_date: "the bureau's own stated removal date",
  dofd: 'measured from the date of first delinquency',
  last_activity: 'measured from the date of last activity',
  date_reported: 'estimated from the report date',
};

/**
 * P3.5 Enhanced: Analyze a negative item using Metro 2 compliance checklist
 *
 * This function performs FACTUAL analysis based on the Metro 2 data categories:
 * 1. Balance and amount checks - balance vs status consistency
 * 2. Status and payment history consistency - status code vs payment pattern
 * 3. Delinquency timing and obsolescence - DOFD accuracy, 7-year limits
 * 4. Third-party collector issues - missing original creditor for debt buyers
 * 5. Data completeness - required fields that are missing
 * 6. Payment status progression validation - late payment aging patterns
 * 7. Account type vs status compatibility - item type validation
 *
 * P3.5 Enhancements:
 * - More robust confidence scoring based on violation count and severity
 * - Extended Metro 2 violation detection patterns
 * - Enhanced FCRA citation accuracy
 *
 * IMPORTANT: Only flags issues that can be PROVEN from the actual data provided.
 * Does NOT fabricate or assume violations.
 */
export function analyzeNegativeItem(item: AnalyzeItemParams, round: number = 1): ItemAnalysisResult {
  const metro2Violations: string[] = [];
  const fcraIssues: string[] = [];
  const reasonCodes: string[] = [];
  const notes: string[] = [];
  const interpretiveFindings: string[] = [];
  let methodology = 'factual';
  let confidence = 0.5;
  
  // P3.5: Track violation severity scores for enhanced confidence calculation
  const violationSeverities: number[] = []; // 0.1 to 1.0 per violation
  
  const itemType = item.itemType.toLowerCase();
  const accountStatus = item.accountStatus?.toLowerCase();
  const paymentStatus = item.paymentStatus?.toLowerCase();
  const amount = item.currentBalance ?? item.amount ?? 0;
  const creditLimit = item.creditLimit ?? 0;
  const pastDue = item.pastDueAmount ?? 0;
  const paymentHistory = item.paymentHistory || item.paymentHistoryGrid || undefined;
  const now = new Date();

  // ---- CHECK 1: Balance and Status Consistency ----
  // Metro 2 Base Segment requires balance to align with status codes
  
  // 1A. Paid/closed accounts should not show balance
  // EXCEPTION: Charge-offs can legitimately retain a balance after charge-off
  // Only flag if status is paid/closed/transferred/etc, NOT charge_off or collection
  if (amount > 0) {
    const zeroBalanceStatuses = ['paid', 'closed', 'transferred', 'sold', 'included_in_bankruptcy'];
    const shouldHaveZeroBalance = accountStatus && zeroBalanceStatuses.includes(accountStatus);
    
    if (shouldHaveZeroBalance) {
      metro2Violations.push(`Account reports a balance of ${formatCurrency(amount)} while account status is "${accountStatus}" - current balance and account status are inconsistent`);
      reasonCodes.push('balance_discrepancy');
      notes.push(`Positive balance conflicts with status "${accountStatus}"`);
      violationSeverities.push(0.8); // High severity - clear contradiction
    }
  }

  // 1B. Balance exceeds credit limit (revolving accounts only)
  // IMPORTANT: For installment/auto/mortgage loans, balance naturally exceeds or differs from any original amount.
  // This check only applies to revolving credit where a limit exists and should bound utilization.
  const normalizedAccountType = item.accountType?.toLowerCase() || '';
  const isRevolvingAccount = [
    'credit_card',
    'revolving',
    'line_of_credit',
    'charge_card',
    'store_card',
  ].includes(normalizedAccountType);
  if (isRevolvingAccount && creditLimit > 0 && amount > creditLimit * 1.1) { // 10% tolerance
    // Hedged ("possible"): held as an interpretive finding, never cited in a letter automatically.
    interpretiveFindings.push(`Reported balance of ${formatCurrency(amount)} exceeds credit limit of ${formatCurrency(creditLimit)} - possible over-limit or reporting error`);
    notes.push(`Balance exceeds credit limit by ${formatCurrency(amount - creditLimit)}`);
    violationSeverities.push(0.6); // Medium-high severity
  }

  // P3.5: Additional balance checks
  if (amount < 0) {
    interpretiveFindings.push(`Account reports a negative balance (${formatCurrency(amount)}) - verify whether this is a credit balance or reporting error`);
    violationSeverities.push(0.4);
  }

  if (pastDue > amount && amount > 0) {
    metro2Violations.push(`Past due amount (${formatCurrency(pastDue)}) exceeds total balance (${formatCurrency(amount)}) - amounts are internally inconsistent`);
    reasonCodes.push('balance_discrepancy');
    violationSeverities.push(0.7); // High severity - impossible numbers
  }

  // 1C. Closed account with credit limit but no balance (might be okay, but note it)
  if (accountStatus === 'closed' && creditLimit > 0 && amount === 0) {
    notes.push('Account is closed with retained credit limit - may be normal depending on furnisher reporting practices');
  }

  // ---- CHECK 2: Status and Payment History Consistency ----
  
  // Current status but has past due amount
  if ((accountStatus === 'current' || paymentStatus === 'current') && pastDue > 0) {
    metro2Violations.push(`Account status shows current but past due amount is ${formatCurrency(pastDue)} - status and delinquency fields conflict`);
    reasonCodes.push('status_inconsistency');
    notes.push('Current status conflicts with past due amount');
    violationSeverities.push(0.75); // High severity
  }

  // Charged off but no balance or charge-off amount
  if (accountStatus === 'charge_off') {
    if (amount === 0 && !item.chargeOffAmount) {
      notes.push('Charged-off account reports no balance - verify whether debt was transferred or paid');
    }
  }

  // P3.5: Paid status but recent payment status
  if ((accountStatus === 'paid' || accountStatus === 'closed') && paymentStatus?.includes('late')) {
    metro2Violations.push(`Account marked as "${accountStatus}" but payment status still shows late payments - status fields are contradictory`);
    reasonCodes.push('status_inconsistency');
    violationSeverities.push(0.2);
  }

  if (paymentHistory && Object.keys(paymentHistory).length > 0) {
    const normalizedCodes = Object.values(paymentHistory).map((code) => String(code).toUpperCase());
    const allHistoryCurrent = normalizedCodes.every((code) => code === 'OK' || code === 'UNK');

    // Historical late codes can remain on an account whose current status is
    // current. The grid alone does not establish a present inconsistency.

    if (allHistoryCurrent && ['charge_off', 'collection'].includes(accountStatus || '')) {
      metro2Violations.push('Payment history grid shows only current/unknown codes while the account status is reported as charge-off or collection.');
      reasonCodes.push('status_inconsistency');
      violationSeverities.push(0.55);
    }
  }

  const reportDate = item.dateReported ? new Date(item.dateReported) : null;
  const lastActivityDate = item.dateOfLastActivity ? new Date(item.dateOfLastActivity) : null;
  const openedDate = item.dateOpened ? new Date(item.dateOpened) : null;

  const obsolescenceClock = itemType === 'inquiry' ? null : getObsolescenceClock({
    itemType,
    bureauStatedRemovalDate: item.bureauStatedRemovalDate,
    dateOfFirstDelinquency: item.dateOfFirstDelinquency,
    dateOfLastActivity: item.dateOfLastActivity,
    dateReported: item.dateReported,
  });

  if (obsolescenceClock) {
    const daysLeft = daysUntilExpiration(obsolescenceClock, now);
    const expiry = formatCalendarDate(obsolescenceClock.expiresOn);

    if (daysLeft <= 0 && obsolescenceClock.confidence !== 'date_reported') {
      metro2Violations.push(`This ${itemType} is still reporting after its reporting period ended on ${expiry} (${OBSOLESCENCE_SOURCE_LABELS[obsolescenceClock.confidence]})`);
      fcraIssues.push(`FCRA § 605(a): Adverse information may not be reported beyond the ${obsolescenceClock.reportingLimitYears}-year period`);
      reasonCodes.push('obsolete');
      notes.push(`Reporting period ended ${expiry}`);
      violationSeverities.push(0.95);
    } else if (daysLeft <= 0) {
      notes.push('Item may be past its reporting period, but only the report date is available. Confirm the date of first delinquency before disputing it as obsolete');
    } else if (daysLeft <= 365) {
      notes.push(`Reporting period ends ${expiry}`);
    }
  }

  const inquiryDate = reportDate ?? lastActivityDate;
  if (itemType === 'inquiry' && inquiryDate) {
    const yearsSinceInquiry = (now.getTime() - inquiryDate.getTime()) / (1000 * 60 * 60 * 24 * 365);
    if (yearsSinceInquiry >= 2) {
      metro2Violations.push(`Hard inquiry dated ${formatCalendarDate(inquiryDate)} is still displayed more than two years later, past the bureaus' two-year inquiry display period`);
      reasonCodes.push('obsolete');
      violationSeverities.push(0.85);
    }
  }

  if (openedDate && reportDate && (itemType === 'collection' || itemType === 'charge_off')) {
    const yearsBetween = (reportDate.getTime() - openedDate.getTime()) / (1000 * 60 * 60 * 24 * 365);
    if (yearsBetween > 2) {
      notes.push(`Account opened ${formatCalendarDate(openedDate)} but reported ${formatCalendarDate(reportDate)} - ${Math.floor(yearsBetween)} year gap may require DOFD verification`);
    }
  }

  const isThirdPartyCollector = itemType === 'collection' && isLikelyCollectionAgency(item.creditorName);
  
  if (isThirdPartyCollector && !item.originalCreditor) {
    metro2Violations.push(`Collection account reported by "${item.creditorName}" does not name the original creditor, so the tradeline is incomplete`);
    fcraIssues.push('FCRA § 607(b): Reporting must be complete enough to be accurate, and a collection tradeline without its original creditor is not');
    reasonCodes.push('incomplete_data');
    notes.push('Collection agency account missing required original creditor information');
    violationSeverities.push(0.2); // Medium severity - required field missing
  }

  // P3.5: Additional collection agency checks
  if (isThirdPartyCollector && item.remarks && item.remarks.toLowerCase().includes('sold')) {
    notes.push('P3.5: Collection account marked as sold - may require original creditor identity for validation');
    violationSeverities.push(0.15);
  }

  // ---- CHECK 4B: Medical debt ----
  const medicalDebt = assessMedicalDebt({
    accountType: item.accountType,
    creditorName: item.creditorName,
    originalCreditor: item.originalCreditor,
    itemType,
    accountStatus,
    amount,
    dateOfFirstDelinquency: item.dateOfFirstDelinquency,
    clientState: item.clientState,
    counselReviewed: item.counselReviewed ?? isStateRuleCounselReviewed(item.clientState),
    now,
  });
  for (const finding of medicalDebt.findings) {
    metro2Violations.push(finding.text);
    reasonCodes.push(finding.code);
    violationSeverities.push(finding.code === 'medical_state_rule' ? 0.8 : 0.6);
  }
  if (medicalDebt.findings.some(finding => finding.code === 'medical_state_rule')) {
    notes.push('Medical Debt State Rule applies: this state\'s rule wording was reviewed by counsel');
  }
  if (medicalDebt.classification === 'possible') {
    notes.push('Possible medical debt: only the creditor name suggests it. Confirm with the client before using medical-debt rules.');
  }

  // ---- CHECK 4C: Contradictions inside this tradeline ----
  const SINGLE_TRADELINE_REASON_CODES = {
    impossible_dates: 'wrong_dates',
    scheduled_payment_after_chargeoff: 'metro2_violation',
    lates_after_chargeoff: 'status_inconsistency',
    balance_after_bankruptcy: 'balance_discrepancy',
    balance_after_transfer: 'balance_discrepancy',
  } as const;
  for (const finding of checkSingleTradeline({
    accountStatus: item.accountStatus,
    paymentStatus: item.paymentStatus,
    balance: amount,
    pastDueAmount: pastDue,
    monthlyPayment: item.monthlyPayment,
    dateOpened: item.dateOpened,
    dateReported: item.dateReported,
    dateOfFirstDelinquency: item.dateOfFirstDelinquency,
    dateOfLastPayment: item.dateOfLastPayment,
    remarks: item.remarks,
    paymentHistory,
  })) {
    if (finding.tier === 'interpretive') {
      interpretiveFindings.push(finding.text);
      continue;
    }
    metro2Violations.push(finding.text);
    reasonCodes.push(SINGLE_TRADELINE_REASON_CODES[finding.code]);
    violationSeverities.push(0.8);
  }

  // ---- CHECK 5: Data Completeness ----
  // Check for missing critical fields based on item type
  
  // Collection/charge-off without a balance amount
  if ((itemType === 'collection' || itemType === 'charge_off') && !amount) {
    notes.push('No balance amount reported for derogatory account - request verification of amount owed');
  }

  // ---- METHODOLOGY SELECTION ----
  // Based on item type and round number
  
  switch (itemType) {
    case 'collection':
      methodology = round === 1 ? 'debt_validation' : 'method_of_verification';
      if (!reasonCodes.includes('verification_required')) {
        reasonCodes.push('verification_required');
      }
      if (notes.length === 0) {
        notes.push('Collection account - requesting debt validation and verification of reporting accuracy');
      }
      break;

    case 'charge_off':
      methodology = 'factual';
      if (!reasonCodes.includes('verification_required')) {
        reasonCodes.push('verification_required');
      }
      if (notes.length === 0) {
        notes.push('Charge-off account - requesting verification of balance, status, and DOFD accuracy');
      }
      break;

    case 'late_payment':
      methodology = 'factual';
      if (!reasonCodes.includes('verification_required')) {
        reasonCodes.push('verification_required');
      }
      if (notes.length === 0) {
        notes.push('Late payment record - requesting verification of payment history accuracy');
      }
      break;

    case 'inquiry':
      methodology = 'factual';
      fcraIssues.push('FCRA § 604: Permissible purpose must be documented');
      reasonCodes.push('verification_required');
      if (notes.length === 0) {
        notes.push('Inquiry - requesting documentation of permissible purpose');
      }
      break;

    default:
      methodology = 'factual';
      if (!reasonCodes.includes('verification_required')) {
        reasonCodes.push('verification_required');
      }
      if (notes.length === 0) {
        notes.push('Requesting verification of account data accuracy and completeness');
      }
  }

  // ---- ROUND-BASED STRATEGY SHIFT ----
  if (round >= 2) {
    methodology = 'method_of_verification';
    fcraIssues.push('FCRA § 611(a)(7): The bureau must describe its verification procedure within 15 days of the request');
    notes.push(`Round ${round}: Requesting method of verification from prior investigation`);
  }

  if (round >= 3) {
    methodology = 'factual';
    notes.push('Round 3+: Another bureau dispute needs information no earlier letter on this item cited');
  }

  // ---- P3.5: ENHANCED CONFIDENCE CALCULATION ----
  // Uses violation severity scores instead of simple increments
  // Factors: violation count, severity scores

  const hasSpecificIssues = metro2Violations.length > 0;

  if (violationSeverities.length > 0) {
    // Calculate confidence based on violation severities
    const avgSeverity = violationSeverities.reduce((a, b) => a + b, 0) / violationSeverities.length;
    // Confidence = base (0.4) + violation contribution
    // Scale: average severity * multiplier based on count
    const violationBoost = Math.min(avgSeverity * (violationSeverities.length * 0.15), 0.5);
    confidence = 0.4 + violationBoost;
  } else {
    // No specific violations found - generic verification request
    confidence = 0.52;
    if (!hasSpecificIssues) {
      notes.unshift('No specific data inconsistencies identified - requesting general verification');
    }
  }

  // Deduplicate
  const uniqueReasonCodes = [...new Set(reasonCodes)];
  const uniqueMetro2 = [...new Set(metro2Violations)];
  const uniqueFcra = [...new Set(fcraIssues)];

  return {
    itemId: item.id,
    creditorName: item.creditorName,
    itemType: item.itemType,
    suggestedMethodology: methodology,
    autoReasonCodes: uniqueReasonCodes,
    metro2Violations: uniqueMetro2,
    fcraIssues: uniqueFcra,
    confidence: Math.min(Math.max(confidence, 0.3), 1), // Clamp between 0.3 and 1.0
    analysisNotes: notes.join('. '),
    interpretiveFindings: [...new Set(interpretiveFindings)],
  };
}

/**
 * Determines if a creditor name is likely a third-party collection agency
 * vs an original creditor reporting their own account.
 * 
 * Original creditors (NOT collection agencies):
 * - Banks: Chase, Capital One, Discover, Citi, etc.
 * - Telecoms: Verizon, AT&T, T-Mobile, etc.
 * - Utilities: Power companies, gas companies
 * - Retailers: Macy's, Amazon, Target, etc.
 * - Credit card issuers
 * 
 * Collection agencies (third-party):
 */
export function isLikelyCollectionAgency(creditorName: string): boolean {
  const name = creditorName.toUpperCase();
  
  // Common collection agency indicators
  const collectionIndicators = [
    'COLLECTION',
    'RECOVERY',
    'ACQUISITIONS',
    'SERVICES',
    'PORTFOLIO',
    'FINANCIAL RECOVERY',
    'DEBT',
    'RECEIVABLE',
    'CREDENCE',
    'MIDLAND',
    'PRA',
    'PORTFOLIO RECOVERY',
    'LVNV',
    'RESURGENT',
    'CAVALRY',
    'ENHANCED RECOVERY',
    'IC SYSTEM',
    'AFNI',
    'ALLIED INTERSTATE',
    'CBCS',
    'CONVERGENT',
    'ERC',
    'GC SERVICES',
    'MEDICREDIT',
    'JEFFERSON CAPITAL',
    'SECOND ROUND',
    'TRANSWORLD',
    'NCO',
    'AMSHER',
    'CREDIT MANAGEMENT',
    'HALSTED',
    'PENDRICK',
    'WAKEFIELD',
    'FMS',
    'PHOENIX FINANCIAL',
    'RADIUS GLOBAL',
    'NORTHLAND',
    'NATIONAL CREDIT',
    'NATIONAL ENTERPRISE',
    'GLOBAL CREDIT',
    'HRS ACCOUNT',
    'SUNRISE CREDIT',
    'CREDIT BUREAU',
  ];
  
  for (const indicator of collectionIndicators) {
    if (name.includes(indicator)) {
      return true;
    }
  }
  
  // Known original creditors (NOT collection agencies)
  const originalCreditorPatterns = [
    // Banks
    'CHASE', 'CAPITAL ONE', 'CITI', 'DISCOVER', 'WELLS FARGO', 'BANK OF AMERICA',
    'SYNCHRONY', 'BARCLAYS', 'AMERICAN EXPRESS', 'AMEX', 'US BANK',
    // Credit cards
    'CREDITONE', 'CREDIT ONE', 'CREDITONEBNK',
    // Telecoms
    'VERIZON', 'AT&T', 'T-MOBILE', 'SPRINT', 'COMCAST', 'XFINITY',
    // Retailers
    'MACY', 'MACYS', 'TARGET', 'WALMART', 'AMAZON', 'KOHLS', 'JC PENNEY',
    'BEST BUY', 'HOME DEPOT', 'LOWES',
    // Auto
    'TOYOTA', 'HONDA', 'FORD', 'GM FINANCIAL', 'ALLY', 'SANTANDER',
    // Fintech/Online lenders
    'KIKOFF', 'SELF LENDER', 'CHIME', 'SOFI', 'UPSTART', 'AVANT', 'LENDING CLUB',
    // Utilities
    'ELECTRIC', 'GAS', 'WATER', 'POWER', 'ENERGY', 'UTILITY',
    // Student loans
    'NAVIENT', 'NELNET', 'SALLIE MAE', 'GREAT LAKES', 'MOHELA',
    // Medical (original providers, not collectors)
    'HOSPITAL', 'MEDICAL CENTER', 'CLINIC', 'HEALTH SYSTEM',
  ];
  
  for (const pattern of originalCreditorPatterns) {
    if (name.includes(pattern)) {
      return false; // This is an original creditor, not a collection agency
    }
  }
  
  // Default: if we can't determine, assume it might be original creditor
  // to avoid false claims about missing original creditor info
  return false;
}

/**
 * Analyze multiple negative items and return consolidated analysis
 */
export function analyzeNegativeItems(items: AnalyzeItemParams[], round: number = 1): ItemAnalysisResult[] {
  return items.map(item => analyzeNegativeItem(item, round));
}

/**
 * Get the best overall methodology for a batch of items
 */
export function getBestMethodologyForBatch(analyses: ItemAnalysisResult[]): string {
  // Priority order for methodologies
  const methodologyPriority: Record<string, number> = {
    'method_of_verification': 4,
    'debt_validation': 3,
    'metro2_compliance': 2,
    'factual': 1,
  };

  let bestMethodology = 'factual';
  let highestPriority = 0;

  for (const analysis of analyses) {
    const priority = methodologyPriority[analysis.suggestedMethodology] || 0;
    if (priority > highestPriority) {
      highestPriority = priority;
      bestMethodology = analysis.suggestedMethodology;
    }
  }

  return bestMethodology;
}

/**
 * Consolidate all reason codes from multiple item analyses
 */
export function consolidateReasonCodes(analyses: ItemAnalysisResult[]): string[] {
  const allCodes = analyses.flatMap(a => a.autoReasonCodes);
  return [...new Set(allCodes)];
}

export type { ClientInfo, NegativeItemInfo, GenerateLetterParams, GenerateMultiItemLetterParams, AnalyzeItemParams };
