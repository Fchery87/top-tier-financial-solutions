/**
 * Authorization wording. This file is the single place the text lives.
 *
 * NOT LEGALLY REVIEWED. Keep `payments_enabled` off until counsel has approved the wording, the
 * notice period and the retry rules (including state-law requirements). When counsel changes the
 * wording, change AUTHORIZATION_VERSION; the portal refuses a submission made against an older version.
 */
export const AUTHORIZATION_VERSION = 'draft-2026-12-04';

export function buildAuthorizationText(input: { payeeName: string; holdDays: number }): string {
  return [
    `I authorize ${input.payeeName} to collect payment for the services I have received, by debiting the bank account I identify on this form, either electronically or by a demand draft (check) drawn on that account.`,
    `Each time ${input.payeeName} issues an invoice, it will send me a notice of the amount. It will not collect that amount until at least ${input.holdDays} days after the notice. If a payment is returned, ${input.payeeName} may try again no more than twice, and only after sending me a new notice that states the earliest date.`,
    `I understand ${input.payeeName} may collect only for services already performed and only the amount shown on the notice. I can revoke this authorization at any time from my client portal or by contacting ${input.payeeName}; revoking stops new collections but does not cancel a payment already submitted.`,
    'I confirm I am an authorized signer on this account and that the account details I entered are correct.',
  ].join('\n\n');
}
