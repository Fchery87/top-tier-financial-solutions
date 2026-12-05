# Phase 2: Bank Account Payments (Design)

Status: draft for review. Depends on Phase 1 (per-deletion billing) and Phase 3 (client workspace). Roadmap: `2026-11-27-client-management-roadmap.md`.

## Goal

Let staff collect an issued, payable invoice from the client's bank account by ACH debit or demand draft (remotely created check), with a consent trail and checks that stop any wrong charge. Owner principle: "We don't wanna have any wrong charges."

## Decisions (made in the design session)

- Decomposed into 2a (shared core: authorization, collection guards, attempts, returns), 2b (ACH processor adapter) and 2c (demand-draft print file). 2a and 2c ship first. 2b waits on a processor choice (the firm is still choosing; credit repair is restricted at many processors).
- Collection is triggered by staff, per invoice, with a click. The system never charges automatically.
- The client enters bank details and e-signs the authorization in the portal. Staff never type or see full account numbers.
- Demand drafts are printed and deposited by staff from a generated print file.
- Advance notice is a fixed hold after the invoice is issued (default 10 days, configurable). Authorization is standing; the hold gives the notice period.
- Architecture: one method-agnostic core with two thin collectors (approach A). Not a set of columns on the invoice, and not a drafts-only build.

Carried from the roadmap: demand drafts are blocked for `telemarketing` engagements (TSR 16 CFR 310.4(a)(9)); collection only against an invoice that passes `decideInvoicePayable`; account numbers use the existing field encryption, masked everywhere, never logged; routing numbers are checked with the ABA checksum; authorization wording gets legal review before release.

## Data

`bank_authorizations`: `id`, `clientId`, `engagementId`, `routingNumber`, `accountNumberEncrypted`, `last4`, `accountType`, `authorizationVersion`, `authorizationText` (frozen copy of what the client saw), `signedAt`, `signedIp`, `signedUserAgent`, `status` (`active`, `revoked`, `superseded`), `revokedAt`, `revokedReason`. A new authorization supersedes the old one.

`payment_attempts`: `id`, `invoiceId`, `authorizationId`, `method` (`ach`, `demand_draft`), `amountCents`, `status` (`pending`, `submitted`, `settled`, `returned`, `failed`), `noticeSentAt`, `holdUntil`, `initiatedBy`, `initiatedAt`, `returnCode`, `returnedAt`, `attemptNumber`. A partial unique index allows one in-flight attempt (`pending` or `submitted`) per invoice.

`payment_audit_log` (existing) gets a row for every attempt, status change, refusal and reveal of account details.

Ids are text (randomUUID), matching existing tables. Migrations are generated with `db:generate` and applied by the owner only.

## Collection flow

1. Issuing the invoice sends the existing `invoice_issued` email, which is the advance notice. When at least one notice email is sent, the system records an `invoice_notice_sent` audit row for the invoice with the date the notice promised (`earliest_collection_date`) and the hold in force. The earliest collection time is the later of that stored date (00:00 UTC) and the issue time plus the configured hold, so lowering the hold setting later never pulls a collection forward. Without a notice row, collection refuses `NOTICE_MISSING`; invoices issued before this rule have no row and must have the notice re-sent. Each attempt records `noticeSentAt` and `holdUntil`.
2. After the hold, staff press Collect and choose ACH or demand draft.
3. `collectInvoice(invoiceId, method, expectedAmountCents, staffUser)` runs these guards in one transaction, in order. A failed guard creates nothing and writes the refusal reason to the audit log. Every refusal is audited except `NOT_FOUND` and an `ATTEMPT_IN_FLIGHT` that comes from losing the unique-index race. The compliance facts (`decideInvoicePayable`) are loaded before the invoice row lock; under the lock the invoice row is read again and compared with the row the facts were loaded for, and any difference refuses `INVOICE_CHANGED`.
   1. The `payments_enabled` setting is on.
   2. ACH is available. The ACH collector refuses until a processor is connected.
   3. Caller holds `payments:collect`.
   4. `decideInvoicePayable` passes (Services Rendered, Compliance Gate, per-charge rule from ADR 0006).
   5. An advance notice is recorded (`NOTICE_MISSING` otherwise) and the hold has expired (the later of the stored notice date and issue time plus the hold). The invoice amount cannot change after issue. Collect also takes the amount the staff member confirmed (`expectedAmountCents`) and refuses `AMOUNT_CHANGED` when the live outstanding balance differs from it.
   6. The client has an `active` authorization covering the engagement.
   7. For a demand draft, the engagement sales channel is not `telemarketing`.
   8. No in-flight attempt, and the retry limit is not reached.
   9. Amount is at most the unpaid balance. No partial charges in 2a.
4. ACH: refused with `ACH_NOT_AVAILABLE` until Phase 2b connects a processor. A stub that only recorded the attempt would show money in flight that was never sent. Demand draft: the attempt is `pending` and staff get a print file; staff mark it `submitted` once deposited.

The unique index is the backstop against two simultaneous clicks.

Further guards added in the final review:

- `BALANCE_CHANGED`: an attempt freezes its amount. Opening or viewing the print file and marking a draft deposited refuse when the invoice's live outstanding balance (the same ledger formula collection uses) no longer equals that amount. Staff cancel the attempt and collect again.
- Manual ledger payments and voids are refused with `ATTEMPT_IN_FLIGHT` while the invoice has a `pending` or `submitted` attempt. The only payment let through is the deposited attempt's own settle (reference `attempt:<id>`). Refunds are not blocked.
- The print file opens only while the attempt is `pending`, and only while `payments_enabled` is on. Once deposited, no second paper draft can be printed.
- Cancelling a `pending` attempt whose print file was opened requires the staff member to confirm the printed draft was destroyed (`paperDestroyed`), which is audited.
- Marking a draft deposited refuses when the attempt's authorization is no longer `active`.

## Returns, retries and revocation

Proposed defaults, for legal review.

- A returned payment sets the attempt `returned` with the code and puts the invoice back to unpaid.
- Retryable codes (insufficient or uncollected funds): up to 2 re-attempts within 180 days of the first attempt, each after a new notice and hold.
- Never-retry codes (unauthorized, authorization revoked, account closed, invalid account): the authorization becomes `revoked`; the portal asks the client to update the account and staff are prompted to follow up.
- Unknown codes are treated as never retry.
- Clients can revoke in the portal at any time. Staff can revoke with a reason. Revocation blocks new attempts immediately and does not cancel an attempt already submitted. A revoke, or a new authorization that supersedes the old one, also fails that authorization's `pending` (not yet deposited) attempts in the same transaction, with an audit row each.
- Reconciliation in 2a is manual: staff mark deposited, settled or returned. Settling goes through the existing invoice ledger code. 2b adds processor webhooks.
- A return that arrives after settlement is recorded as a ledger refund by hand in 2a.
- Refunds and reinsertion credits stay manual.

## Demand-draft print file

Generated on request. It carries the full account number, so it needs `payments:reveal_bank_details`, opens a 15-minute reveal window, writes an audit row, and is watermarked. Staff never see the number elsewhere.

## Capabilities

`payments:collect` (initiate), `payments:reveal_bank_details` (print file), `payments:record_outcome` (mark deposited, settled, returned, cancel a pending attempt, and staff revocation of an authorization). Granted separately so the person who collects need not see full numbers.

## Screens

Portal: Payment method page (routing and account entered twice, full authorization text before e-sign, confirmation), saved account shown as "Checking ••••1234" with Replace and Revoke, invoice page showing notice date and earliest collection date.

Staff Billing tab: per-invoice payment status, hold expiry, attempt history; Collect button disabled with the first failing reason; draft print screen with deposited, settled and returned actions.

Emails: authorization received, upcoming charge notice, settled, returned, revoked.

## Testing

Unit: ABA checksum, return-code classification, hold calculation, guard order. A test per guard proving it blocks the charge. Unique-index and concurrency test, reveal audit test (number never logged), route capability tests. All mock-tested; nothing can be verified against a real database or processor in the agent environment.

## Rollout

- ADR 0007 records that the billing gates are now enforced and collection is allowed behind them. It amends ADR 0002 and ADR 0006.
- `payments_enabled` stays off until the authorization wording and the retry and notice rules pass legal review.
- Owner applies migrations after a production-copy rehearsal.

## Out of scope

Card payments, automatic collection, partial payments, refunds by bank transfer, the real ACH processor adapter (2b).

## Open items for the owner

- Choose an ACH processor that accepts credit repair (blocks 2b).
- Legal review of the authorization wording, the 10-day hold, and the retry limits, including state-law requirements.
- Confirm the firm's bank procedure for depositing demand drafts and for reporting returns.
