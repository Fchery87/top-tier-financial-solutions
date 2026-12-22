/**
 * The one registry of dispute reason codes. Every list that names a reason code is derived from this table or checked
 * against it by a test: the wizard presets, the codes served by GET /api/workspace/disputes/generate-letter, the bureau
 * and recipient-safe letter descriptions, and the codes in config/dispute-strategies.yaml. Add a code here first.
 *
 * Plain data with no server imports, so client components and routes can both use it.
 */

export type ReasonCodeOfferCategory = 'factual' | 'situational' | 'ownership_claim' | 'custom';

export interface ReasonCodeOffer {
  label: string;
  description: string;
  category: ReasonCodeOfferCategory;
}

export interface ReasonCodeDefinition {
  code: string;
  /** How the code is offered by the API list (DisputeThisPanel); absent when the code is not offered there. */
  api?: ReasonCodeOffer;
  /** How the code is offered as a wizard preset; absent when staff cannot pick it by hand there. */
  wizard?: ReasonCodeOffer;
  /** What a letter to a bureau says for this code. Every code has one, so a letter never prints a raw code. */
  letter: string;
  /** What a letter to a furnisher or collector may say. Absent for a code that is only a bureau request (ADR 0004). */
  nonBureau?: string;
}

export const REASON_CODE_REGISTRY: readonly ReasonCodeDefinition[] = [
  {
    code: "verification_required",
    api: { label: "Verification Required", description: "Demanding documented verification of account data under FCRA 611", category: "factual" },
    wizard: { label: "✓ Request Verification (Recommended)", description: "I am requesting documented verification of this account data under FCRA Section 611. The furnisher must provide proof that this information is complete and accurate per Metro 2 standards.", category: "factual" },
    letter: "I am requesting a reasonable reinvestigation of this account under FCRA Section 611. Please confirm each disputed detail with the furnisher and correct or delete anything that cannot be verified.",
  },
  {
    code: "inaccurate_reporting",
    api: { label: "Inaccurate Reporting", description: "Information contains inaccuracies requiring investigation", category: "factual" },
    wizard: { label: "✓ Inaccurate Information", description: "The information being reported contains inaccuracies. I am disputing the accuracy of this data under FCRA Section 623 and demanding a reasonable investigation.", category: "factual" },
    letter: "The information being reported contains inaccuracies that do not reflect the true status of this account. I am disputing the accuracy of this data under the Fair Credit Reporting Act.",
    nonBureau: "The information being reported for this account is inaccurate and does not reflect its true status.",
  },
  {
    code: "metro2_violation",
    api: { label: "Metro 2 Violation", description: "Account fails Metro 2 format compliance standards", category: "factual" },
    wizard: { label: "✓ Metro 2 Compliance Violation", description: "This account contains Metro 2 format compliance violations and does not meet the maximum possible accuracy standard required under FCRA Section 607(b).", category: "factual" },
    letter: "This account contains Metro 2 format compliance violations. The reported data does not meet the \"maximum possible accuracy\" standard required under FCRA Section 607(b).",
  },
  {
    code: "incomplete_data",
    api: { label: "Incomplete Data", description: "Missing required Metro 2 data fields", category: "factual" },
    wizard: { label: "✓ Incomplete Data Fields", description: "This account is being reported with incomplete information, missing required Metro 2 data fields necessary for accurate credit reporting.", category: "factual" },
    letter: "This account is being reported with incomplete information, missing required Metro 2 data fields necessary for accurate credit reporting.",
    nonBureau: "This account is being reported with incomplete information.",
  },
  {
    code: "missing_dofd",
    api: { label: "Missing DOFD", description: "Derogatory account lacks required Date of First Delinquency", category: "factual" },
    wizard: { label: "✓ Missing Date of First Delinquency", description: "This collection or charged-off account does not report a Date of First Delinquency (DOFD). FCRA Section 623(a)(5) requires the furnisher to report it, and the 7-year reporting period runs from it.", category: "factual" },
    letter: "This derogatory account does not report a Date of First Delinquency. FCRA Section 623(a)(5) requires the furnisher of a delinquent account that has been placed for collection, charged off, or subjected to a similar action to report that date, and the reporting period under FCRA Section 605(c) runs from it.",
    nonBureau: "This delinquent account does not report a Date of First Delinquency.",
  },
  {
    code: "status_inconsistency",
    api: { label: "Status Inconsistency", description: "Account status conflicts with payment history data", category: "factual" },
    wizard: { label: "✓ Status Code Inconsistency", description: "The Account Status Code is inconsistent with the Payment Rating and payment history pattern. This internal data inconsistency violates Metro 2 format requirements.", category: "factual" },
    letter: "The account status conflicts with the payment rating and payment history reported for the same account. These fields cannot all be accurate at the same time.",
    nonBureau: "The account status conflicts with the payment rating and payment history reported for the same account. These fields cannot all be accurate at the same time.",
  },
  {
    code: "balance_discrepancy",
    api: { label: "Balance Discrepancy", description: "Reported balance inconsistent with account records", category: "factual" },
    letter: "The reported balance information is inaccurate or inconsistent with other account data fields. This discrepancy indicates a data integrity failure.",
    nonBureau: "The reported balance is inconsistent with other information reported for this account.",
  },
  {
    code: "obsolete",
    api: { label: "Obsolete (7+ Years)", description: "Information exceeds FCRA reporting period", category: "situational" },
    wizard: { label: "Obsolete Information (7+ Years)", description: "This information is obsolete and has exceeded the FCRA 7-year reporting period.", category: "situational" },
    letter: "This information is obsolete. It is being reported beyond the period allowed by FCRA Section 605.",
    nonBureau: "This information is obsolete. It is being reported beyond the period allowed by FCRA Section 605.",
  },
  {
    code: "duplicate",
    api: { label: "Duplicate Entry", description: "Account appears multiple times on report", category: "situational" },
    wizard: { label: "Duplicate Account", description: "This account appears multiple times on my credit report.", category: "situational" },
    letter: "This account appears multiple times on my credit report, which is a duplicate entry.",
    nonBureau: "This account appears multiple times on my credit report, which is a duplicate entry.",
  },
  {
    code: "paid_collection",
    api: { label: "Paid Collection", description: "Paid in full but still showing unpaid", category: "situational" },
    letter: "This collection account has been paid in full but is still being reported as unpaid.",
    nonBureau: "This collection account has been paid in full but is still being reported as unpaid.",
  },
  {
    code: "closed_by_consumer",
    api: { label: "Closed by Consumer", description: "Account closure status reported incorrectly", category: "situational" },
    letter: "This account was closed at my request, but it is being reported incorrectly.",
    nonBureau: "This account was closed at my request, but it is being reported incorrectly.",
  },
  {
    code: "wrong_balance",
    api: { label: "Wrong Balance/Amount", description: "Reported amounts are incorrect", category: "situational" },
    wizard: { label: "Incorrect Balance", description: "The balance reported is incorrect and does not reflect the actual amount owed.", category: "situational" },
    letter: "The reported balance and/or payment amounts are incorrect and do not reflect accurate account information.",
    nonBureau: "The reported balance and/or payment amounts are incorrect and do not reflect accurate account information.",
  },
  {
    code: "wrong_status",
    api: { label: "Wrong Status", description: "Account status is inaccurate", category: "situational" },
    wizard: { label: "Wrong Account Status", description: "The account status being reported is inaccurate and requires verification.", category: "situational" },
    letter: "The account status being reported is inaccurate and requires verification.",
    nonBureau: "The account status being reported is inaccurate.",
  },
  {
    code: "wrong_dates",
    api: { label: "Wrong Dates", description: "Dates are reported incorrectly", category: "situational" },
    wizard: { label: "Incorrect Dates", description: "The dates associated with this account are being reported incorrectly.", category: "situational" },
    letter: "The dates associated with this account are being reported incorrectly and require verification.",
    nonBureau: "The dates associated with this account are being reported incorrectly.",
  },
  {
    code: "unauthorized_inquiry",
    api: { label: "Unauthorized Inquiry", description: "Inquiry lacks documented permissible purpose", category: "situational" },
    wizard: { label: "Unauthorized Inquiry", description: "This inquiry lacks documented permissible purpose under FCRA Section 604.", category: "situational" },
    letter: "This inquiry was made without my authorization or permissible purpose.",
    nonBureau: "This inquiry was made without my authorization or permissible purpose.",
  },
  {
    code: "not_mine",
    api: { label: "⚠️ Not My Account (Requires Confirmation)", description: "Client confirms they never opened this account", category: "ownership_claim" },
    wizard: { label: "⚠️ Not My Account (CLIENT MUST CONFIRM)", description: "This account does not belong to me. I have never opened or authorized this account. WARNING: Only use if client confirms this is true.", category: "ownership_claim" },
    letter: "This account does not belong to me. I have never opened, authorized, or used this account.",
    nonBureau: "This account does not belong to me. I have never opened, authorized, or used this account.",
  },
  {
    code: "identity_theft",
    api: { label: "⚠️ Identity Theft (Requires Police Report)", description: "Account opened fraudulently - requires documentation", category: "ownership_claim" },
    wizard: { label: "⚠️ Identity Theft (REQUIRES DOCUMENTATION)", description: "This account was opened fraudulently as a result of identity theft. WARNING: Should have police report or FTC Identity Theft Report.", category: "ownership_claim" },
    letter: "This account was opened fraudulently as a result of identity theft.",
    nonBureau: "This account was opened fraudulently as a result of identity theft.",
  },
  {
    code: "mixed_file",
    api: { label: "⚠️ Mixed File (Wrong Person)", description: "Account belongs to different consumer with similar info", category: "ownership_claim" },
    letter: "This account belongs to another consumer and has been incorrectly placed on my file.",
    nonBureau: "This account belongs to another consumer and has been incorrectly placed on my file.",
  },
  {
    code: "fraud",
    letter: "This account or activity is fraudulent and I did not authorize it.",
  },
  {
    code: "never_late",
    api: { label: "⚠️ Never Late (Client Must Verify)", description: "Client confirms all payments were on time", category: "ownership_claim" },
    wizard: { label: "⚠️ Never Late (CLIENT MUST CONFIRM)", description: "I have never been late on this account. WARNING: Only use if client confirms all payments were on time.", category: "ownership_claim" },
    letter: "The reported late payment history is inaccurate. I have always made payments on time for this account.",
    nonBureau: "The reported late payment history is inaccurate. I have always made payments on time for this account.",
  },
  {
    code: "paid_in_full",
    wizard: { label: "Paid in Full", description: "This account has been paid in full but is still showing a balance or negative status.", category: "situational" },
    letter: "This account has been paid in full but is still showing a balance or negative status.",
  },
  {
    code: "settled",
    wizard: { label: "Account Settled", description: "This account was settled but is not being reported correctly.", category: "situational" },
    letter: "This account was settled but is not being reported correctly.",
  },
  {
    code: "included_bankruptcy",
    wizard: { label: "Included in Bankruptcy", description: "This account was included in bankruptcy and should reflect discharged status.", category: "situational" },
    letter: "This account was included in bankruptcy and should reflect discharged status.",
  },
  {
    code: "unverified_account",
    letter: "I am requesting verification of this account under FCRA Section 611. Please confirm with the furnisher that each reported detail is complete and accurate, and correct or delete anything that cannot be verified.",
  },
  {
    code: "medical_state_rule",
    letter: "This account is medical debt, and the law of the state where I live limits how medical debt may be reported.",
  },
  {
    code: "medical_bureau_policy",
    letter: "This medical collection should not appear under the credit bureaus' own published medical debt policy.",
  },
  {
    code: "cross_bureau_mismatch",
    letter: "The credit bureaus report this same account with different details. They cannot all be accurate, so the information you report must be reinvestigated and corrected.",
  },
  {
    code: "dofd_cross_bureau_mismatch",
    letter: "The date of first delinquency you report for this account is later than the date another credit bureau reports for the same account. The reporting period runs from that date, so it must be verified and corrected.",
  },
  {
    code: "reaged_account",
    letter: "The date of first delinquency for this account has moved later since an earlier report. The date a delinquency began cannot change, so the account has been re-aged and must be corrected.",
    nonBureau: "The date of first delinquency reported for this account has moved later since an earlier report. The date a delinquency began cannot change.",
  },
  {
    code: "reinserted_item",
    letter: "This account was removed from my report and has reappeared. Deleted information may be reinserted only after the furnisher certifies it is complete and accurate, and only with written notice to me under FCRA Section 611(a)(5)(B).",
  },
  {
    code: "changed_after_verification",
    letter: "You reported this account to me as verified, but its details have changed since then. I am asking you to reinvestigate it.",
  },
  {
    code: "missing_dispute_flag",
    letter: "I continue to dispute this account, but it is not reported as disputed. The reporting is incomplete without that notation.",
    nonBureau: "I continue to dispute this account, but it is not reported as disputed. The reporting is incomplete without that notation.",
  },
  {
    code: "new_evidence",
    letter: "Since my last dispute I have information about this account that the earlier reinvestigation did not consider. Please conduct a new reinvestigation that takes it into account.",
  },
  {
    code: "previously_disputed",
    letter: "I have disputed this item before, and the response did not resolve my concerns about how it is reported.",
  },
  {
    code: "request_verification_method",
    letter: "Please provide the specific method of verification used in your prior investigation, including how the disputed information was verified and with whom.",
  },
  {
    code: "no_response",
    letter: "I did not receive a timely response to my prior dispute, so I am requesting reinvestigation and a complete written response.",
  },
  {
    code: "demand_deletion",
    letter: "Because no timely response was received, I am requesting deletion of information that was not investigated and cannot be verified as accurate.",
  },
  {
    code: "repeat_verification",
    letter: "I have disputed this item before and it was reported as verified, but I have not been shown enough detail to see that the reporting is complete and accurate.",
  },
  {
    code: "fcra_non_compliance",
    letter: "I do not believe my earlier dispute was handled as the Fair Credit Reporting Act requires, so I am asking you to correct this and respond to me in writing.",
  },
  {
    code: "settled_not_updated",
    letter: "I settled this account, but its status has not been updated.",
  },
  {
    code: "no_validation",
    letter: "I have not received validation of this debt from the collector, so I dispute it.",
  },
  {
    code: "invalid_status_code",
    letter: "I dispute the status reported for this account. The status code does not match the condition of the account.",
  },
  {
    code: "payment_rating_mismatch",
    letter: "I dispute the payment rating reported for this account. It does not match my payment history.",
  },
  {
    code: "balance_exceeds_limit",
    letter: "I dispute the balance on this account. It is reported as higher than the credit limit reported for it.",
  },
  {
    code: "method_of_verification",
    letter: "Please provide the specific method of verification used in your prior investigation, including how the disputed information was verified and with whom.",
  },
  {
    code: "bureau_discrepancy",
    letter: "The credit bureaus report this same account with different details. They cannot all be accurate, so the information you report must be reinvestigated and corrected.",
  },
];

export type DisputeReasonCodeOffer = ReasonCodeOffer & { code: string };

/** The codes the API serves and the Dispute-this panel offers, in registry order. */
export const DISPUTE_REASON_CODES: ReadonlyArray<DisputeReasonCodeOffer> = REASON_CODE_REGISTRY
  .filter((definition): definition is ReasonCodeDefinition & { api: ReasonCodeOffer } => Boolean(definition.api))
  .map(definition => ({ code: definition.code, ...definition.api }));

/** The wizard's reason presets, in registry order, followed by the free-text option. */
export const WIZARD_REASON_PRESETS: ReadonlyArray<DisputeReasonCodeOffer> = [
  ...REASON_CODE_REGISTRY
    .filter((definition): definition is ReasonCodeDefinition & { wizard: ReasonCodeOffer } => Boolean(definition.wizard))
    .map(definition => ({ code: definition.code, ...definition.wizard })),
  { code: 'custom', label: 'Custom Instruction', description: 'Enter your own dispute instruction', category: 'custom' },
];

/** What a bureau letter says for each code. */
export const REASON_CODE_LETTER_DESCRIPTIONS: Readonly<Record<string, string>> = Object.fromEntries(
  REASON_CODE_REGISTRY.map(definition => [definition.code, definition.letter]),
);

/** What a letter to a furnisher or collector may say, for the codes that have a recipient-safe statement. */
export const REASON_CODE_NON_BUREAU_DESCRIPTIONS: Readonly<Record<string, string>> = Object.fromEntries(
  REASON_CODE_REGISTRY.flatMap(definition => (definition.nonBureau ? [[definition.code, definition.nonBureau]] : [])),
);

const OFFERED_REASON_CODES = new Set(DISPUTE_REASON_CODES.map(reason => reason.code));

export function isDisputeReasonCode(code: string): boolean {
  return OFFERED_REASON_CODES.has(code);
}
