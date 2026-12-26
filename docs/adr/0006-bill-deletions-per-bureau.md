# ADR 0006: Bill Deletions per Bureau from Verified Proof

## Status

Accepted

Amends ADR 0002: for pay-per-delete invoices the engagement-level Results-Verified Billing Lock is replaced by a per-charge rule. Phase 2 (live bank-account collection) is covered by ADR 0007.

## Context

The firm bills pay-per-deletion, priced by item type, plus a separately priced credit audit. The code before this change could not do that: the only qualifying billing event was `first_dispute_package_submitted`, an invoice covered one event at one flat amount, a `deleted` dispute outcome created no charge, and the pay-per-delete lock checked one engagement-level verification date rather than each deletion. Audit reports were also visible to clients before any Report Release Approval.

ADR 0002 requires that fees be gated by services rendered and, for result-based billing, by verified results. That intent stands. This ADR changes the granularity at which results are verified and billed.

## Decision

The billable unit is one Deletion of one tradeline from one bureau. One account deleted from two bureaus is two charges.

Proof is a newer approved credit report that no longer shows the item, or an uploaded bureau results letter. Staff verify every charge; uncertain matches are never offered for one-click confirmation.

Charges are priced from Client Fee Terms frozen at signing. A locked row is never edited; new prices need a new agreement.

Verified charges are invoiced once per dispute round, one line per charge. A Round Invoice is a draft until staff issue it, and issuing is the staff approval of the deletion claims it makes to the client.

A reinsertion on the same bureau within 6 calendar months of the invoice's issue date reverses the charge, settled by credit on a later invoice or by refund. Reappearance after 6 months is informational only.

The engagement-level Results-Verified Billing Lock still applies to invoices whose lines are all `legacy`, so existing invoices are not newly blocked.

### Amendment (2026-12-23): any letter can earn a charge

The owner's rule is that a client is charged when an account is removed from a credit report, whatever letter caused it.

- A sent letter to a creditor, furnisher or collector is checked against every bureau that reported the account on the original report. Each bureau that removes it is one charge.
- A combined letter is checked for every account it lists.
- One account at one bureau is charged once, however many letters covered it. The earliest letter sent that can be billed is recorded on the charge and sets its round. A letter answered before the fee terms were locked, or covered by a legacy invoice, never hides a later one, and a letter sent before the terms gives way to a later one. A letter sent after an earlier one was answered "deleted" never takes that removal's charge, on any path, unless its own report is newer than that answer and still listed the account. A "deleted" answer counts here only when the letter covered one account at one bureau.
- When the bureaus disagree, one account is stored as several items. The item that was negative at the bureau sets the charge's type and price, whichever item the letter named. If the bureau reported the account but no item was negative there, the charge needs staff review.
- A round's invoice drafts itself only when every dispute in the round has a response. Companies often never reply, so staff may need to draft that round by hand. A charge for a round already invoiced rides the next invoice.
- A letter covers the accounts listed when it was generated. Staff who drop an account from a draft must generate the letter again, not only edit the text.
- When staff upload a bureau's results letter they pick the exact account and bureau. A past "deleted" answer on a letter covering several accounts or bureaus creates a charge only for those a newer report shows were removed.

Proof, the recorded send date, locked fee terms and staff verification are unchanged.

### Amendment (2026-12-26): late-removals invoice for already-billed rounds

Owner-approved on 2026-12-25.

When a deletion is verified after its own dispute round's invoice has already been issued and no later dispute round will follow, staff may manually draft a late-removals invoice covering all currently eligible verified, unbilled, unflagged charges of the engagement whose round's invoice is issued.

- A late-removals invoice is never auto-drafted; staff trigger it explicitly. A normal round draft still carries eligible late charges as before, and whichever draft runs first binds the charge so no charge can ever appear on two live invoices.
- If a charge's own round invoice is still a draft, staff void that draft and re-draft the round rather than opening a late-removals invoice.
- At most one late-removals draft may exist per engagement at a time; once issued (or voided), another late-removals invoice may be drafted for removals verified afterwards.
- Late-removals invoices store negative sequence numbers (`-1, -2, ...`) in `invoices.dispute_round` (chosen across all of the engagement's late invoices, void included) so `invoices_one_live_per_round` holds without a schema change while positive dispute rounds and cycle numbering stay unaffected. Negative numbers are internal only and are never exposed to screens, emails, or client-facing JSON.
- Issuing, compliance/payability checks, open reinsertion credits, voiding, refunds, bank collection, and reinsertion reversals work identically to regular Round Invoices.

## Consequences

Every deletion claim is backed by stored evidence and a named staff verifier, and every status change is written to the payment audit log.

Implemented behavior beyond the original spec:

- A charge stays `verified` while it sits on a draft round invoice and becomes `invoiced` only when the invoice is issued. Voiding the invoice returns its charges to `verified`.
- A charge verified after its round was invoiced rides the next round's invoice.
- When an import shows a billed item back on its bureau inside the window, the charge is flagged for staff, who confirm or dismiss the flag. Confirming on a paid invoice reverses the charge and opens a credit, applied to the next invoice or settled by refund. If the invoice is unpaid, or partly paid for less than the charge, the invoice is voided first.
- Refunds are capped so a client is never paid twice for one reversal (`REFUND_EXCEEDS_UNCREDITED`).
- The line-based pay-per-delete rule applies only to `credit_restoration` engagements. `credit_audit` invoices use the engagement-level `credit_audit_delivered` Services Rendered event, recorded when an audit report is released.
- Audit report release is gated: the portal serves only the stored snapshot of the latest released report, and client score endpoints use only analyses at or before the latest release. Clients see slightly stale scores until the next release.
- Backfilling charges from past `deleted` outcomes always creates them as `needs_review`, and skips disputes responded on or before the engagement's latest non-void legacy invoice, which already billed them. A genuinely new deletion in that span must be added through a bureau letter upload.
- Only an approved parse can prove absence, so Phase 1 adds a staff action to approve or reject a parse.

Billing is tracked; bank collection is governed by ADR 0007.

## Rollout

Migration 0056 and the application deploy must ship together, because 0056 backfills `release_status` to `released` for existing audit reports and the new portal code only serves released reports. Migration 0057 adds the `invoice_issued` email trigger and must be applied together with 0055 and 0056, since the issue action sends that email. Apply the migrations in order after a production backup and the enum precheck.
