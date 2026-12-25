/**
 * What staff read when the lint refuses a letter. Fixed sentences per finding code, so no letter text, name or account
 * number ever reaches an error message.
 */
const REASONS: Record<string, string> = {
  company_voice: 'A letter is the client\'s own. It may not name the company or speak for the client, as in "my client", "on behalf of the client" or "our firm".',
  staff_warning: 'The text carries a warning meant for staff. Remove it.',
  goodwill_inaccuracy_claim: 'A goodwill letter concedes the reporting is accurate. Remove the wording that says it is wrong or disputes it, or choose a dispute strategy.',
  bureau_demand_to_non_bureau: 'A letter to a creditor or collector may not carry credit bureau demands, such as asking it to investigate, verify, delete or remove, or citing FCRA 611 or 623.',
  validation_window_claim: 'A debt validation letter may not say or suggest whether the 30-day validation window is open or has passed.',
  ownership_denial: 'The text denies owning the account, which needs an approved ownership reason code.',
  unapproved_never_late: 'The text says the account was never late, which needs the never-late reason code.',
  unapproved_unauthorized_inquiry: 'The text says an inquiry was unauthorized, which needs that reason code.',
  direct_dispute_investigation_demand: 'A letter to a furnisher may not demand an investigation under FCRA 623(a)(8).',
  undocumented_identity_theft: 'The text mentions identity theft or fraud, which needs a documented identity theft claim.',
  creditor_unverifiable: 'The stored creditor name cannot be read, so the letter cannot be checked. The dispute record must be repaired first.',
  unreadable_value: 'A stored value for this account cannot be read, so the letter would print an error marker. The record must be repaired first.',
  unknown_account_number: 'The letter names an account number that does not match the client record.',
  unknown_creditor: 'The letter names a creditor that does not match the client record.',
};

export function lintRefusalBody(error: unknown): { error: string; code: 'LETTER_LINT_BLOCKED' } {
  const codes = typeof error === 'object' && error !== null && 'findingCodes' in error && Array.isArray(error.findingCodes) ? error.findingCodes : [];
  const reasons = [...new Set(codes)].map(code => REASONS[String(code)]).filter(Boolean);
  return {
    error: `The letter was not created because it failed a compliance check. ${reasons.join(' ') || 'Change the typed instructions and try again.'}`,
    code: 'LETTER_LINT_BLOCKED',
  };
}
