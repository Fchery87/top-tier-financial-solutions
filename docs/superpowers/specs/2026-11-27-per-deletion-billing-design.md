# Per-Deletion Billing Design (Phase 1)

Date: 2026-11-27
Status: Draft for owner review
Roadmap: `2026-11-27-client-management-roadmap.md`

## Problem

The firm bills pay-per-deletion, priced by item type, plus a separately priced credit audit.
The current code cannot do this:

- The only qualifying billing event is `first_dispute_package_submitted`
  (`src/app/api/workspace/services-rendered-events/route.ts:44`).
- An invoice covers one event at one flat fee-plan amount. There are no invoice line items.
- A `dispute_outcomes` row with outcome `deleted` creates no charge.
- The pay-per-delete lock in `src/lib/billing-readiness.ts` checks one engagement-level
  verification date, not each deletion.
- Audit reports have no Report Release Approval: `src/app/api/portal/audit-report/route.ts`
  shows the client the latest saved report immediately, against `CONTEXT.md`.

## Decisions made with the owner

| Question | Decision |
|---|---|
| Unit of charge | Per bureau. One account deleted from two bureaus is two charges. |
| Proof of deletion | A newer imported report no longer shows the item, or an uploaded bureau results letter shows it deleted. Staff always confirm. |
| Invoicing cadence | One invoice per dispute round, one line per verified deletion. |
| Audit fee | Billable once the audit report is released to the client. Billed on the Credit Audit Engagement's own invoice (`CONTEXT.md`, Credit Audit Engagement). |
| Prices | One standard price list by item type. Staff may adjust a client's prices before the agreement is sent. Prices are frozen at signing. |
| Reinsertion | If a billed item reappears on the same bureau within 6 months of its invoice being issued, the charge is reversed and credited or refunded. |

## Scope

In scope: fee schedules, client fee terms frozen at signing, deletion charges with
matching evidence, round invoices with line items, reinsertion reversals, audit report
release approval and the audit fee, the enum conversions billing depends on, staff and
portal screens for all of it.

Out of scope: collecting money (Phase 2), the subscription, milestone and flat-fee models
(unchanged), report item corrections (Phase 4).

## Data model

All amounts are integer cents. All new tables follow existing schema conventions
(`text` ids from `randomUUID()`, `created_at`/`updated_at`).

### New enums

- `negative_item_type`: `late_payment`, `collection`, `charge_off`, `repossession`,
  `foreclosure`, `bankruptcy`, `judgment`, `tax_lien`, `inquiry`, `other`.
  Replaces the free-text `negative_items.item_type`.
- `dispute_outcome`: `deleted`, `verified`, `updated`, `no_response`, `frivolous`.
  Replaces the free-text `dispute_outcomes.outcome`.
- `specific_bureau`: `transunion`, `experian`, `equifax`. Used by new tables only;
  existing `bureau` text columns that also allow `combined` are not converted in Phase 1.
- `billing_status`: `active`, `paused`, `cancelled`. Replaces
  `client_billing_profiles.billing_status`.
- `fee_charge_kind`: `deletion`, `credit_audit`.
- `deletion_charge_status`: `detected`, `needs_review`, `verified`, `rejected`,
  `invoiced`, `reversed`, `waived`.
- `deletion_proof_kind`: `report_absence`, `bureau_letter`.
- `invoice_line_kind`: `deletion`, `credit_audit`, `reinsertion_credit`, `legacy`.

Enum migrations run a precheck that lists every existing value outside the enum. The
migration fails if any are found, so values are mapped explicitly, never silently.

### `fee_schedules`

The firm's standard price list. Versioned, never edited once active.

- `id`, `name`, `version` (int), `status` (`draft` | `active` | `retired`),
  `activated_at`, `created_by_id`, timestamps.
- At most one `active` row (partial unique index).

### `fee_schedule_items`

- `id`, `fee_schedule_id`, `charge_kind` (`fee_charge_kind`), `item_type`
  (`negative_item_type`, null when `charge_kind = 'credit_audit'`), `amount_cents` (> 0).
- Unique on (`fee_schedule_id`, `charge_kind`, `item_type`).
- Every schedule has an `other` deletion price, used when no specific price exists.

### `client_fee_terms`

A client's prices for one Service Engagement, copied from the active schedule and
optionally adjusted by staff.

- `id`, `client_id`, `service_engagement_id`, `source_fee_schedule_id`,
  `source_fee_schedule_version`.
- `prices` (text holding JSON, as the rest of the schema does): `{ deletion: { [item_type]: cents }, credit_audit?: cents }`,
  validated with zod on every read and write.
- `status`: `draft` | `locked` | `superseded`. `locked_at`, `client_agreement_id`.
- One non-superseded row per engagement.
- `draft` terms can be edited by staff. Sending the agreement renders the per-item price
  table into the agreement content and `fee_terms_snapshot`. Signing sets `locked`. A
  `locked` row is never updated; changing a client's prices needs a new agreement, which
  supersedes the old terms.

### `deletion_charges`

One row per negative item per bureau that may be billable.

- `id`, `client_id`, `service_engagement_id`, `negative_item_id`, `bureau`
  (`specific_bureau`), `dispute_id`, `dispute_round`.
- Snapshots at detection: `item_type`, `creditor_name`, `account_number_masked`,
  `amount_cents` (from the engagement's locked `client_fee_terms`).
- `status` (`deletion_charge_status`).
- Proof: `proof_kind`, `baseline_report_id` (last report showing the item),
  `proof_report_id` (report without it, for `report_absence`), `proof_document_url` and
  `proof_document_name` (uploaded letter in R2, for `bureau_letter`).
- Matching evidence: `match_confidence` (0–100), `match_signals` (text holding JSON: which signals
  matched, the digits compared, the creditor names compared, the reason for the
  classification).
- Review: `detected_at`, `verified_by_id`, `verified_at`, `rejected_by_id`,
  `rejection_reason`.
- Billing: `invoice_line_item_id`.
- Reversal: `reinsertion_report_id`, `reversed_by_id`, `reversed_at`, `reversal_reason`,
  `credit_line_item_id` (the credit line that settled it, or null until applied),
  `refund_payment_id` (when settled by refund instead).
- `tradeline_identity`: `<bureau>|<tradelineMatchKey>` from `src/lib/tradeline-matching.ts`
  (computed with `tradelineKey: null`, as `item-timeline.ts` does across pulls). When no key
  can be computed (no date opened), it is `<bureau>|item:<negative_item_id>` and the charge
  is always `needs_review`.
- Partial unique index on (`service_engagement_id`, `tradeline_identity`) where
  `status <> 'rejected'`. Negative items are stored per report, so the same account has a
  new `negative_items` row on every import; uniqueness must follow the tradeline, not the
  row. One deleted tradeline on one bureau is one charge, priced by the disputed item's
  type. A rejected detection does not block a later real deletion.

### `invoice_line_items`

- `id`, `invoice_id`, `kind` (`invoice_line_kind`), `description`, `amount_cents`
  (positive, except `reinsertion_credit` which is negative), `deletion_charge_id`,
  `services_rendered_event_id`, `created_at`.
- Lines are never edited after the invoice is issued.

### Changes to existing tables

- `invoices`: add `dispute_round` (int, null). Partial unique index on
  (`service_engagement_id`, `dispute_round`) where `dispute_round IS NOT NULL AND status <> 'void'`:
  one live invoice per round.
- `audit_reports`: add `service_engagement_id`, `release_status`
  (`draft` | `released`), `released_by_id`, `released_at`.
- `services_rendered_events`: new event type `credit_audit_delivered`, recorded when an
  audit report is released.

## Deletion detection

Detection extends `src/lib/tradeline-matching.ts` and `src/lib/item-timeline.ts`. It does
not build a second matcher.

### Trigger

1. A credit report reaches `parser_review_status = 'approved'` for a client with a Credit
   Restoration engagement on the pay-per-delete fee model. Today only an automatic parse
   sets `approved` (`src/lib/credit-analysis.ts:497`); reports parsed as `needs_review` have
   no way to be approved. Phase 1 adds a staff action to approve or reject a parse
   (`disputes:write`), and approving runs detection. Staff can also re-run detection from
   the Billing tab.
2. Staff upload a bureau results letter and pick which items and bureaus it covers.

### Which items are checked

Negative items that have been disputed on that bureau in this engagement and have no live
`deletion_charges` row for that bureau.

### Coverage rule

A report can only prove absence on a bureau it covers. If the new report does not cover
the bureau, its parse failed, or its `parser_review_status` is not approved, no
`report_absence` charge is created for that bureau.

### Matching

For each checked item, find its best candidate on the new report, same bureau only:

| Signal | Use |
|---|---|
| Account digits | Compare only digit positions both masks reveal. A disagreement means a different account. No overlapping digits means this signal is unavailable, not a match. |
| Creditor name | Normalized, compared against both `creditor_name` and `original_creditor` on each side. |
| Item type | Must agree. |
| Date opened | Same month is a strong signal; a different month counts against. |
| Balance, original creditor | Supporting signals. |

### Classification

- **Clearly gone**: no candidate reaches the review threshold. Create the charge as
  `detected`.
- **Uncertain**: a candidate exists but key signals are missing or conflict. Create the
  charge as `needs_review`. It is never offered for one-click confirmation.
- **Still there**: a strong candidate matches. No charge.

The thresholds are constants in the matcher module, covered by tests, and recorded in
`match_signals` for each decision.

### Look-alikes that are never `detected`

- **Transfer**: the item is gone but a new collection appears on that bureau with the same
  original creditor or a balance within 10%. Classified `needs_review` with reason
  `possible_transfer`.
- **Update, not deletion**: the account still reports but the negative detail is gone.
  Recorded as an Update outcome. No charge.
- **Bureau letter covering an item still on a newer report**: `needs_review`, reason
  `letter_contradicted_by_report`.

## Verification

Staff open a charge and see the baseline and proof side by side (or the letter). They
either confirm it, which sets `verified` with `verified_by_id` and `verified_at`, or
reject it with a required reason, which sets `rejected`. `needs_review` charges need the
reviewer to tick that they have checked the flagged signal before confirming.

Only `verified` charges can be invoiced. Every status change is written to
`payment_audit_log`.

## Round invoices

When a dispute round's responses are all recorded (or staff choose "bill this round"), a
draft invoice is created for that engagement and round:

- One `deletion` line per `verified` charge in that round, described as
  `"<Creditor>, <item type>, <Bureau>"`, at the charge's frozen amount.
- `reinsertion_credit` lines for reversed charges not yet settled, as long as the invoice
  total stays above zero. Leftover credit carries to the next invoice.
- `invoices.amount` equals the sum of lines. The billing store enforces this in the same
  transaction that writes the lines, and rejects any write that breaks it.

Staff review the draft and issue it. Issuing runs `decideInvoicePayable`. Verified charges
from a round that is already invoiced go on the next round's invoice.

### Changes to `decideInvoicePayable`

- `pay_per_delete_results_unverified` no longer reads the engagement-level
  `results_verified_at`. It blocks when the invoice has no `deletion` line, or any
  `deletion` line points to a charge that is not `verified` or `invoiced`.
- The Compliance Gate, Services Rendered, sales-channel and telemarketing checks are
  unchanged.

### Report Release Approval

Invoice lines make deletion claims to the client. Issuing the invoice is the staff
approval of those claims, as `CONTEXT.md` requires for client-facing deletion claims.

## Audit fee

- Releasing an audit report to the client is a new staff action: it sets `released` and
  records `credit_audit_delivered` for the report's Credit Audit Engagement.
- The portal shows only `released` audit reports.
- The audit engagement's invoice has one `credit_audit` line at the engagement's locked
  audit price.
- Existing audit reports are backfilled as `released`, since clients can already see them.

## Reinsertion

On every import, `item-timeline.ts` reinsertion findings are checked against charges in
`invoiced` status. If the item reappears on the same bureau within 6 calendar months of
the invoice's issue date, the charge is flagged and shown to staff.

When staff confirm:

- **Invoice unpaid**: staff void the invoice and reissue it without the charge (the
  existing void flow). The charge returns to `rejected` with reason `reinserted`.
- **Invoice paid**: the charge becomes `reversed`. A `reinsertion_credit` goes on the next
  invoice, or staff record a refund through the existing refund flow when no further
  invoices are expected.
- A dispute task for the reinserted item is created.

Reappearance after 6 months is shown for information only and changes nothing.

## Existing data

- **Existing invoices**: each gets one `legacy` line for its full amount.
- **Existing pay-per-delete clients**: their signed agreement shows one flat price.
  A `locked` `client_fee_terms` row is created with that flat amount for every item type,
  which is what they agreed to. New prices apply only through a new agreement.
- **Existing `dispute_outcomes` marked `deleted`**: no charges are created
  retroactively. Staff can open a "backfill deletions" review for a client to create
  charges from past outcomes; each one still needs verification.

## Screens

### Staff, Billing tab

- Fee terms panel: the client's per-item price table and status (draft, locked). Editable
  while draft.
- Deletions panel with filters: Needs review, Detected, Verified, Invoiced, Reversed.
  Each row opens the side-by-side evidence view.
- Upload bureau letter: pick the file, then the items and bureaus it covers.
- Round invoices: draft invoices per round with lines, an Issue action, and the payable
  check's blockers in plain language.

### Staff, settings

- Fee schedule editor: create a draft version, set prices per item type and the audit
  price, activate. Activating retires the previous version.

### Staff, audit report

- A Release to client action on saved audit reports.

### Client portal

- Invoice view with lines. Each deletion line shows creditor, masked account digits,
  bureau, and the dates of the report that showed it and the report or letter that proves
  it removed.
- Email when an invoice is issued.

## Error handling

- Matching never throws on bad data. Missing fields make a signal unavailable, which
  pushes the item toward `needs_review`, never toward `detected`.
- Detection runs after parsing in its own transaction. If it fails, the import still
  succeeds, the failure is logged with `logServerEvent`, and staff can re-run detection
  from the Billing tab.
- Price lookup with no locked terms for the engagement creates no charge and raises a
  Billing-tab warning: "Fee terms are not locked for this engagement".
- Every write path returns typed results (`created` / `rejected` with code), matching
  `src/lib/billing-store.ts`.

## Testing

- Unit tests for the matcher: masked-digit overlap rules, every look-alike case,
  coverage rule, threshold boundaries.
- Unit tests for `decideInvoicePayable` with the new line-based rule.
- Unit tests for reinsertion window boundaries (day before, day of, day after 6 months).
- Store tests: one live charge per item per bureau, invoice total equals line sum,
  issued lines immutable, credit never makes an invoice total zero or negative.
- Route tests for each new endpoint, including capability refusal.
- Migration precheck tests with out-of-enum values.
- Portal test: unreleased audit reports are not returned.

## New ADR

ADR 0006, "Bill deletions per bureau from verified proof", records the per-bureau unit,
the proof rule, staff verification, the 6-month reinsertion policy and the round invoice.
It amends ADR 0002 by replacing the engagement-level results lock for pay-per-delete with
the per-charge rule.

## Glossary additions (`CONTEXT.md`)

- **Deletion Charge**: a billable record of one item's Deletion from one bureau, backed by
  proof and staff verification.
- **Fee Schedule** and **Client Fee Terms**.
- **Round Invoice**.
- **Reinsertion Credit**.

## Implementation notes (added while planning)

- `deletion_charges` also gets `reinsertion_flagged_at`, set when an import shows a billed
  item back on its bureau and cleared if staff dismiss the flag.
- The qualifying Services Rendered event depends on the engagement type:
  `first_dispute_package_submitted` for Credit Restoration, `credit_audit_delivered` for
  Credit Audit. Today `createInvoice` requires `first_dispute_package_submitted` for every
  engagement, so audit engagements cannot be invoiced at all.
- A round's draft invoice is created by the "Bill this round" action, and automatically
  when a verification leaves the round with no `detected` or `needs_review` charges and
  every dispute in the round has a response. Outcomes are usually recorded before the
  proving report is imported, so drafting at response time alone would be empty.
- Invoices whose lines are all `legacy` keep the old engagement-level pay-per-delete check,
  so payments on existing invoices are not blocked.
- A charge on a draft invoice keeps `verified` and carries `invoice_line_item_id`. Issuing
  sets `invoiced`. Voiding the invoice clears `invoice_line_item_id` and returns its
  charges to `verified`.
