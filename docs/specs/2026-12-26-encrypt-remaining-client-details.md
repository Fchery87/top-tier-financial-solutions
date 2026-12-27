# Spec for #120: protect the remaining readable client details

Status: approved by the owner on 2026-12-26 (both parts). Each part needs its own merge approval.

## Facts checked (2026-12-26)

- All target columns are `text`, so no migration is needed.
- SQL text search (`ilike`) runs only on `tasks.title/description` and `creditor_addresses.normalized_name`. Neither is encrypted here.
- `fcra_compliance_items` is written and deleted but no query reading its creditor name was found.
- `credit_reports.raw_data` holds scores, totals, counts and the review marker only.

## Part 1: names, notes and messages (low risk)

| Column | Decision |
|---|---|
| `dispute_letter_revisions.prompt_used` | Stop saving; the script clears old values |
| `dispute_letter_revisions.lint_findings` | Encrypt |
| `fcra_compliance_items.creditor_name` | Encrypt (NOT NULL, so not dropped) |
| `invoice_line_items.description` | Encrypt; refuse to show or send an unreadable line |
| `consumer_profiles` middle name, city, state, zip | Encrypt |
| `client_notes.content`, `clients.notes`, `messages.content`, `client_feedback.comment` | Encrypt |
| Staff free text: `negative_items.notes/manual_reason/disposition_reason`, `disputes.response_notes/escalation_reason`, `dispute_outcomes.notes`, `item_corrections.reason`, `deletion_charges.rejection_reason/reversal_reason`, `client_identity_documents.notes/rejection_reason`, `client_secondary_bureau_freezes.notes`, `invoice_payments.notes`, `client_agreements.cancellation_reason` | Encrypt |
| `invoices.description`, `invoices.refund_reason` | Encrypt (added after review: copies of the line description and refund note) |

## Part 2: account numbers and signed agreements (touches billing matching and legal records)

| Column | Decision |
|---|---|
| `credit_accounts.account_number`, `disputes.account_number` | Encrypt. Every match, reparse, billing and letter path must decrypt first. An unreadable number goes to staff review, never to a charge |
| `client_agreements.content/signature_data/fee_terms_snapshot`, `letter_approvals.signature_text` | Encrypt; the decrypted text must equal the signed text byte for byte |

## Left readable, with the reason

- `clients.email`, `user.email`, lead and invite emails: sign-in and matching need them.
- Leads (`consultation_requests`): contact details only; the phone column is too short for encrypted text, so it needs a migration. Later ticket if wanted.
- `credit_reports.raw_data`, `credit_analyses`, scores, balances, payment history: numbers and markers the app filters or calculates on.
- `fcra_compliance_items.notes`, `compliance_gate_checks.notes`: fixed system wording.
- `tasks.title/description`: staff search needs them; system-written tasks leave out creditor names. Staff can still type anything.
- File names, IP addresses, email log subjects: needed for display, evidence and delivery checks.
- `payment_audit_log.details`: the permanent payment record, including void, dismissal and settlement reasons.
- `deletion_charges.account_number_masked`: already reduced to at most the last four visible digits (`****1234` or an already-masked bureau value) for display and duplicate-charge guards.
- `credit_accounts.tradeline_key` and `deletion_charges.tradeline_identity`: `tradeline_key` holds `<reportId>:<provider>-<index>` (no account number or creditor name); `tradeline_identity` backs the unique per-engagement billing index and holds `<bureau>|digits:<last4>|<YYYY-MM>` (at most the last four visible digits), `<bureau>|creditor:<normalized-name>|<YYYY-MM>` when the number is fully masked, or `<bureau>|item:<negativeItemId>` when undated.

## Checks

- Each new column is in `ENCRYPTED_FIELDS` and in the rotation script; a test compares the two lists.
- Old readable rows still open before the script has run.
- Real Postgres on a throwaway branch: import a report, write notes and messages, bill a round, detect a removal, sign an agreement; then the columns hold only encrypted text and the screens still show the right values.
- Rotation: dry run, execute, second dry run `rotated=0`.
- Part 2 also runs the whole deletion-matching and billing suites and gets a security review.

## Order

Part 1 PR, then Part 2 PR. Each: Neon builds, Astra reviews, owner approves the merge. Then deploy, then one rotation on production (its own yes) covers these too. Undoing the code after rotation is not safe, as in `docs/DATABASE.md`.
