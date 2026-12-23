import type { Selection } from '@/lib/letter-library-selector';
import { getNonBureauReasonDescriptions, getPromptReasonDescriptions } from './letter-prompt-data';
import { requireBureauMailingAddress } from '@/lib/bureau-address';
import { formatCalendarDate } from './letter-dates';
import { nonBureauStrategy, type RecipientAddress } from '@/lib/non-bureau-dispute';
import { nonBureauMethodologyFor, renderNonBureauRecipient, reportedInfoToken } from './non-bureau-letter';

export interface DisputeLetterPromptInput {
  round: number;
  targetRecipient: 'bureau' | 'creditor' | 'collector' | 'furnisher' | 'cfpb';
  clientData: { name: string };
  itemData: {
    creditorName: string;
    originalCreditor?: string;
    accountNumber?: string;
    itemType: string;
    amount?: number;
    dateReported?: string;
    /** A personal-information value under dispute. It is not an account number and is never masked as one. */
    disputedValue?: string;
    bureau: string;
  };
  reasonCodes: string[];
  customReason?: string;
  metro2Violations?: string[];
  librarySelection?: Selection;
  demandDeletion?: boolean;
  methodology?: string;
  recipientAddress?: RecipientAddress;
}

function formatCurrency(cents: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
  }).format(cents / 100);
}

function formatItemType(type: string): string {
  return type.split('_').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

function buildMetro2ViolationsSection(violations?: string[]): string {
  if (!violations || violations.length === 0) return '';
  const uniqueViolations = [...new Set(violations.filter(Boolean))];
  if (uniqueViolations.length === 0) return '';

  return [
    '=== METRO 2 COMPLIANCE VIOLATIONS (MUST CITE THESE IN LETTER BODY) ===',
    'The AI analysis identified the following specific Metro 2 violations.',
    'You MUST integrate these into your dispute explanation section.',
    '',
    ...uniqueViolations.map((violation, index) => `${index + 1}. ${violation}`),
    '',
    '=== END OF VIOLATIONS - CITE ALL OF THESE IN LETTER ===',
  ].join('\n');
}

function formatRecipientAddress(input: DisputeLetterPromptInput): string {
  if (input.targetRecipient === 'bureau') {
    return requireBureauMailingAddress(input.itemData.bureau);
  }

  return renderNonBureauRecipient(input.itemData.creditorName, input.recipientAddress);
}

/**
 * Produces provider instructions exclusively from already-approved letter facts.
 * It has no database, policy, or provider dependency.
 */
export function buildDisputeLetterPrompt(params: DisputeLetterPromptInput): string {
  const reasonDescription = getPromptReasonDescriptions(params.reasonCodes);
  const nonBureauMethodology = nonBureauMethodologyFor(params.targetRecipient, params.methodology);
  const nonBureauReason = nonBureauMethodology ? getNonBureauReasonDescriptions(params.reasonCodes, nonBureauMethodology) : '';
  // Metro 2 findings are bureau-dispute material; a furnisher or collector letter does not carry them.
  const metro2Section = nonBureauMethodology ? '' : buildMetro2ViolationsSection(params.metro2Violations);
  const recipientAddress = formatRecipientAddress(params);
  const targetLabel = params.targetRecipient === 'bureau'
    ? params.itemData.bureau.toUpperCase()
    : params.itemData.creditorName;
  const deterministicStrategy = nonBureauMethodology
    ? nonBureauStrategy(nonBureauMethodology)
    : null;
  const defaultStrategy = deterministicStrategy ?? (params.demandDeletion
    ? 'No timely response was received. Request deletion of information that was not investigated and cannot be verified; do not request a method of verification.'
    : params.targetRecipient !== 'bureau' && params.targetRecipient !== 'cfpb'
    ? 'This is a courtesy request sent directly to the furnisher. Ask it to review and correct its reporting. Do not claim the furnisher is legally required to investigate.'
    : params.round >= 3
    ? 'This is a repeat bureau dispute that raises information the earlier disputes did not include. Lead with that new information and request a new reinvestigation that considers it.'
    : params.round === 2
      ? 'This is a method-of-verification follow-up. Request a description of the prior reinvestigation procedure under FCRA Section 611(a)(7).'
      : 'This is an initial factual dispute. Request investigation and correction or removal if unverifiable.');
  // A furnisher or collector letter carries its own deterministic strategy; library bureau context never overrides it.
  const strategy = deterministicStrategy ?? params.librarySelection?.chosen?.promptContext ?? defaultStrategy;
  const legalCitations = nonBureauMethodology
    ? []
    : params.librarySelection?.chosen?.legalCitations?.filter(Boolean).slice(0, 2) || [];
  const requestRules = nonBureauMethodology
    ? `- Follow the ROUND STRATEGY exactly. This letter is not a bureau dispute: make only the request the strategy describes, and do not ask the recipient to carry out any other review or check.`
    : `- Ask for investigation, verification, and correction or removal if the information cannot be verified.
  - If this is Round 2 and the strategy is a method-of-verification follow-up, include a request for the method of verification.
- If this is Round 3 or later, lead with the information the earlier disputes did not include. Do not repeat earlier arguments on their own.`;
  const libraryAuthority = legalCitations.length > 0
    ? `\nRELEVANT AUTHORITY\nGround the request in: ${legalCitations.join(', ')}.\nCite at most two, in plain language. Do not stack citations.\n`
    : '';

  return `${nonBureauMethodology === 'goodwill' ? 'Write a goodwill request letter' : 'Write a factual credit dispute letter'} in plain text only.

RULES
- Do not threaten legal action, damages, or punishment.
- Do not claim identity theft, fraud, or ownership denial unless the provided reasons explicitly support it.
- Do not cite Metro 2 field numbers. Refer only to segment and field names when needed.
- Keep the tone professional, specific, and factual.
- Do not write an Enclosures section or list attached documents; any enclosures are added to the letter separately.
- Write in the first person as the client (I, me, my). The letter is the client's own: never name or speak for a credit repair company, firm or representative, and never write "my client", "our client" or "on behalf of" the client.
${nonBureauMethodology ? '- Do not write an Enclosures section or list attached documents; any enclosures are added to the letter separately.\n' : ''}${nonBureauMethodology === 'goodwill' ? '- This is a request for a courtesy, not a dispute. Do not say or suggest that anything reported is inaccurate, incomplete or unverified.' : '- For each disputed detail, name the reported value and why it is inaccurate or incomplete, using only values given in the account details, reasons, or violations above. Never state a reported value that is not provided. Do not fall back to a bare demand for verification when the data shows a specific problem.'}
${nonBureauMethodology ? '' : '- Do not demand original contracts, ledgers, or other documents from a credit bureau. The FCRA requires a reasonable reinvestigation, not production of documents.\n'}${params.itemData.disputedValue ? '- The reported information is the placeholder [[REPORTED_INFO_1]]. Write it exactly once, exactly as written; it is replaced with the real value after you write. Never write the value yourself.\n' : ''}- Begin at the "Re:" subject line or the salutation. Do not write a sender header, the client's address, a date line, or the recipient's address; those are added to the letter separately.
- End with "Sincerely," followed by the client's name.
${requestRules}

LETTER CONTEXT
Recipient (for the salutation only):
${recipientAddress}
Target: ${targetLabel}
Round: ${params.round}
Client Name: ${params.clientData.name}
Account Name: ${params.itemData.creditorName}
${params.itemData.originalCreditor ? `Original Creditor: ${params.itemData.originalCreditor}` : ''}
${params.itemData.accountNumber ? `Account Number: ****${params.itemData.accountNumber.slice(-4)}` : ''}
${params.itemData.disputedValue ? `Reported information: ${reportedInfoToken(0)}` : ''}
Item Type: ${formatItemType(params.itemData.itemType)}
${params.itemData.amount ? `Reported Amount: ${formatCurrency(params.itemData.amount)}` : ''}
${params.itemData.dateReported ? `Date Reported: ${formatCalendarDate(params.itemData.dateReported)}` : ''}
${nonBureauMethodology ? (nonBureauReason ? `Reason Description: ${nonBureauReason}` : '') : `Reason Description: ${reasonDescription}`}
${params.customReason ? `Additional Context: ${params.customReason}` : ''}
${metro2Section || (nonBureauMethodology ? '' : 'No specific Metro 2 issue list was provided. Request verification of the reported data for accuracy and completeness.')}

ROUND STRATEGY
${strategy}
${libraryAuthority}

Return only the letter text, from the subject line or salutation through the signature.`;
}
