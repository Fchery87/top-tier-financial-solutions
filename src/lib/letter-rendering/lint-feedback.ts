/**
 * What the provider is told when a draft fails linting. The lint messages quote letter text (creditor names, account
 * numbers, and any disputed personal value that was put back into the letter), so none of them is ever sent: each
 * finding is described by a fixed sentence keyed on its code, and nothing is taken from the letter.
 */
const FINDING_FEEDBACK: Record<string, string> = {
  company_voice: 'Write in the first person as the client. Do not name a company, firm or representative, and do not write "my client", "our client" or "on behalf of" the client.',
  goodwill_inaccuracy_claim: 'This is a goodwill request: the reporting is accurate. Do not say it is inaccurate, incorrect or disputed.',
  staff_warning: 'Remove notes and guidance meant for staff.',
  bureau_demand_to_non_bureau: 'Do not ask this company to investigate or verify; make only the request in the round strategy.',
  ownership_denial: 'Remove language denying ownership of the account; no approved reason supports it.',
  unapproved_never_late: 'Remove the claim that the account was never late; no approved reason supports it.',
  unapproved_unauthorized_inquiry: 'Remove the claim that an inquiry was unauthorized; no approved reason supports it.',
  direct_dispute_investigation_demand: 'Remove any demand that the recipient investigate; this letter may only make the request in the round strategy.',
  undocumented_identity_theft: 'Remove references to identity theft or fraud; none is documented.',
  threat_language: 'Remove threats and damages language.',
  statute_not_allowlisted: 'Cite only the statutes named in the instructions.',
  unknown_account_number: 'Mention only the account number shown in the account details, masked as given.',
  validation_window_claim: 'Remove any statement about when a notice arrived or whether the request is inside or outside a 30-day period.',
  unknown_creditor: 'Name only the creditor and original creditor given in the account details, exactly as given.',
};

const GENERIC_FEEDBACK = 'Follow the instructions and the account details exactly, and do not add unsupported claims.';

/** Fixed feedback for a failed lint, from the finding codes alone. */
export function lintFeedbackForCodes(codes: readonly string[]): string {
  const sentences = [...new Set(codes)].map(code => `[${code.replace(/[^a-z0-9_]/gi, '')}] ${FINDING_FEEDBACK[code] ?? GENERIC_FEEDBACK}`);
  return `The previous draft failed deterministic linting. Correct these findings and do not add unsupported claims: ${sentences.join(' ')}`;
}

/** Fixed feedback for a draft that did not keep the placeholders as written. */
export const PLACEHOLDER_FEEDBACK = 'The previous draft did not keep each [[REPORTED_INFO_n]] placeholder exactly as written, once each. Write every placeholder exactly once, unchanged.';

/** Feedback for any other failure of the draft: nothing about it is repeated. */
export const GENERIC_DRAFT_FEEDBACK = `The previous draft could not be used. ${GENERIC_FEEDBACK}`;
