# 06: Retire legacy billing, case, and SLA tables, unify Billing tab, and schedule crons

Spec: [02-core-crm-and-bloat-removal.md](../../specs/02-core-crm-and-bloat-removal.md#5-as-an-operator-i-want-one-unified-pay-per-deletion-plus-demand-draft-billing-flow-and-scheduled-automated-reminders)
Blocked by: 05
Size: medium
Status: done
Branch: feat/ticket-06-retire-legacy-tables

## Goal

Remove all remaining code references to retired legacy tables (`fee_configurations`, `client_billing_profiles`, `client_cases`, `case_updates`, `client_documents`, `dispute_batches`, `dispute_letter_templates`, `bookings`, `sla_definitions`, `sla_instances`), keep ADR 0006's per-deletion billing lock intact without `loadFeePlan`, unify the Billing tab around pay-per-deletion + Demand Drafts/ACH, generate the guarded retirement migration, and schedule all cron routes via `vercel.json`.

## Done when

- [x] `src/lib/billing-facts.ts` and `src/lib/billing-readiness.ts` treat every `credit_restoration` engagement as `pay_per_delete` (preserving ADR 0006's per-charge verification lock without reading `client_billing_profiles`), and `POST /api/workspace/agreements` validates and populates fee terms from `client_fee_terms` instead of legacy `loadFeePlan`.
  - Verified: `billing-readiness.test.ts` "enforces the per-deletion lock for every credit_restoration engagement, with no fee model to bypass it" (seen failing first); `billing-facts.test.ts` asserts 3 selects and no `feePlan`/`feeModel`; `deletion-backfill-run.test.ts` refuses a credit-audit engagement; `agreements-create.test.ts` (6 tests: 400 missing engagement, 404 foreign engagement, 409 `FEE_TERMS_REQUIRED`, terms rendered from `client_fee_terms`).
- [x] `BillingTab.tsx` removes legacy `FeePlanCard` and duplicate legacy invoice panels, presenting one unified pay-per-deletion + Credit Audit flow (`fee_schedules`, `client_fee_terms`, `deletion_charges`, `round_invoices`) alongside `PaymentsPanel` (Demand Drafts primary + ACH), and global `/workspace/billing` rows link directly to `/workspace/clients/[id]/billing`.
  - Verified: `BillingTab.test.tsx` (6 tests, seen failing first: no FeePlanCard, ledger shows non-draft invoices once, Record payment gated per invoice by `payable` with blockers listed, Create invoice only for Credit Audit); `InvoiceList.test.tsx` (2 tests: invoice number links to the client billing tab, row click navigates). Global `/workspace/billing` now lists invoices only (Fee Plans tab removed). `PaymentsPanel` untouched and its tests pass.
- [x] All code references to `sla_definitions`/`sla_instances` (in `disputes/route.ts`, `disputes/[id]/route.ts`, `dispute-escalation-runner.ts`), `dispute_batches`, `dispute_letter_templates` (including dead audit helper), `/api/workspace/cases`, `/api/portal/cases`, `/api/workspace/clients/documents`, and `bookings` are removed.
  - Verified: grep over `src`, `scripts`, `e2e` finds no reference to the retired tables, routes or helpers (the only `batchId` left is `dispute-triage.ts`'s in-memory grouping label, unrelated to the dropped column). `workspace-route-tree.test.ts` and `list-pagination.test.ts` no longer list the deleted routes. The `/workspace/bookings` Cal.com embed page has no DB access and stays.
- [x] A guarded Drizzle migration remaps any legacy `client_documents.id` values in `evidence_packets` and `disputes.response_document_id` to `client_identity_documents.id`, drops `disputes.batch_id`, `letter_approvals.batch_id`, and `invoices.billing_profile_id`, and drops all retired CMS/legacy tables cleanly in empty-DB `replay-migrations.mjs`.
  - Verified on a throwaway local Postgres 19 cluster (port 55432), never `DATABASE_URL`: `replay-migrations.mjs` on an empty DB printed "Replayed 68 migrations cleanly." Remap test: applied 0000-0066, seeded legacy rows (see Notes), applied `0067_retire_legacy_tables.sql` twice (second run is a no-op); every expected remap/clear matched, 0 retired tables, columns or enums left, no rows deleted. `drizzle-kit generate` afterwards reports "No schema changes".
- [x] `vercel.json` schedules `/api/cron/client-reminders`, `/api/cron/dispute-escalations`, and `/api/cron/nudge-stalled-clients`, all three export `GET` handlers using `src/lib/cron-auth.ts`, and `/workspace/compliance` removes hardcoded `avg_response_time_hours: 24` and links agreement alerts to client agreements.
  - Verified: `cron-auth-routes.test.ts` (19 tests: GET 200 with a valid secret, GET 401 with an invalid one, and the `vercel.json` paths/schedules); `agreement-alerts.test.ts` (4 tests: one alert per client linking to `/workspace/clients/{id}/overview`, never `/workspace/agreements`). `avg_response_time_hours` is gone from the page.
- [x] Unhappy path handled: creating an invoice for a `credit_restoration` engagement without verified `deletion_charges` still refuses with HTTP 409; cron calls with invalid `CRON_SECRET` return 401.
  - Verified: `billing-payable-gate.test.ts` and `billing-store.test.ts` (`createInvoice` on a restoration engagement returns 409 `ROUND_INVOICE_REQUIRED` with blocker `pay_per_delete_line_unverified`, before any event lookup); `billing-readiness.test.ts` keeps the per-line lock on round invoices; cron GET 401 as above.
- [x] Tests cover per-deletion lock enforcement without `client_billing_profiles`, `GET` cron routes, unified `BillingTab`, and strict migration replay, and the full check suite passes.
  - Partial: the tests exist and pass. `npm run typecheck` 0 errors, `npm run lint` clean, and Vitest on `src/__tests__/api`, `src/__tests__/architecture`, `src/__tests__/app`, `src/__tests__/db`, `src/lib` (277 files / 2616 tests) and `src/components`, `src/__tests__/components`, `src/__tests__/lib`, `src/__tests__/integration`, `src/app` plus the proxy and fast-lane tests (111 files / 881 tests) all pass. Not run on this machine by instruction (low RAM): `npm run build`, `npm run test`, `npm run test:fast`, E2E. The migration replay is a manual local run, not a CI test. Run the full suite in CI before merge.

## Notes

- Never apply the retirement migration to production `DATABASE_URL`; include an owner rollout checklist note in the PR.
- Keep Demand Drafts and ACH intact behind ADR 0007 and `payments_enabled` controls.

## Build notes (2026-12-14)

### Remap design (migration 0067)

- Migration 0059 copied each `client_documents` row into `client_identity_documents` and stored the source id in `legacy_client_document_id` (UNIQUE). 0067 maps each legacy id to that copy, so the mapping is deterministic.
- A legacy id is remapped only when the copy belongs to the same client as the dispute or packet. This means a remap can never attach another client's document.
- Unmappable legacy ids are cleared:
  - `disputes.response_document_id` is set to NULL.
  - The id is removed from the JSON arrays.
  - Unmappable means 0059 left the row behind because no client matched its user, or the copy belongs to a different client of the same user.
- Rows are never deleted.
- A JSON column that does not parse but contains a legacy id is cleared: NULL for `disputes.evidence_document_ids`, `'[]'` for `evidence_packets.document_ids`.
- Ids that are not legacy ids (uploads since 0059) are kept, in order. A duplicate created by mapping onto an already-listed copy is dropped.
- `disputes.evidence_document_ids` is remapped too, although the ticket names only `evidence_packets` and `response_document_id`. It also held `client_documents` ids, and evidence reads now use `client_identity_documents` only.
- The remap runs inside a `DO` block guarded by `to_regclass('public.client_documents')`. On an empty database every update is a no-op.

### Why 0067 was hand-edited

The generated SQL had four problems, fixed by hand:

1. It dropped the tables with CASCADE first and then dropped the FK constraints, which no longer existed, so it would fail. Constraint, index and column drops now run first. Tables drop child-before-parent without CASCADE, so an unexpected dependent object stops the migration instead of being silently dropped.
2. The generated `DISABLE ROW LEVEL SECURITY` statements were removed, because RLS was never enabled on these tables.
3. The remap was prepended, since drizzle-kit cannot generate data migrations.
4. `IF EXISTS` was added throughout, so a partly applied run can be repeated.

Shipped migrations 0000-0066 are untouched.

### Local remap test (seeded legacy rows)

| Seeded row | After 0067 |
|---|---|
| D1 (client C1): response `L1` -> I1; evidence `["L1","N1","L3"]` | response `I1`; evidence `["I1","N1"]` (L3 was never copied) |
| D2 (client C2): response `L2`, whose copy belongs to C1 | response NULL; evidence `[]` |
| D3: response `N1`, already an identity id | untouched |
| D4: response `L3`, not copied; evidence is unparseable text containing `L1` | response NULL; evidence NULL |
| D5: `L4` plus its copy `I4` | response `I4`; evidence `["I4"]` (deduplicated) |
| P1 `["L1","L3","N1"]` | `["I1","N1"]` |
| P2 (C2) `["L2"]` | `[]` |
| P3 unparseable | `[]` |
| P4 `["N1"]` | untouched |

- Populated fee configuration, billing profile, dispute batch (with `disputes.batch_id` set), SLA, case update and booking rows were dropped cleanly.
- The `scripts/enum-precheck.ts` preview query on the same seed printed `4|1|2|2|4|3`, matching the expected counts.

### Behaviour changes to review

- `createInvoice` now refuses every `credit_restoration` engagement with 409 `ROUND_INVOICE_REQUIRED`. Restoration is billed only through round invoices built from verified deletion charges.
- The single-amount path is for Credit Audit only. Its amount comes from the locked fee terms or from staff.
- `decideInvoicePayable` keeps the engagement-level results-verified lock for legacy restoration invoices with no deletion lines. A legacy flat-fee restoration invoice that was payable before may now stay locked until results are verified. This is stricter, never looser.
- `/api/workspace/billing` POST with `type: fee_config | billing_profile` returns 410 `BILLING_TYPE_RETIRED`. GET lists invoices only.
- `/api/portal/documents` POST still accepts `case_id` but ignores it.
- The portal dashboard no longer gates on a case and always renders after loading.
- Overview readiness `has_case` became `has_engagement`, meaning an active service engagement exists.
- Compliance agreement alerts link to `/workspace/clients/{id}/overview` until ticket 08 adds an Agreements tab.
- `nudge-stalled-clients` runs weekly (Mondays 15:00 UTC) so it does not email clients daily. The other two crons run daily, which is Hobby-compatible.
- `scripts/enum-precheck.ts` no longer checks `client_billing_profiles`. It now previews the 0067 remap counts, guarded by `to_regclass`.
- `scripts/backfill-legacy-fee-terms.ts`, `legacy-fee-terms.ts` and the deprecated-letter audit script and helper were deleted with their tests.
- The evidence helper (`src/lib/client-documents/evidence.ts`) was rewritten before its test was rerun. Its tests and the three route suites that use it were updated to the one-table shape.

### Owner rollout checklist (owner-only; also the PR notes)

Migration 0067 is **irreversible**: it drops 10 tables, 3 columns and 2 enums, and rewrites document ids. An agent never runs any of these steps against production.

1. **Snapshot.** Take a Neon snapshot (or branch) of production. This is the recovery point for every later step.
2. **Precheck (read-only).** Run `npx tsx scripts/enum-precheck.ts` against production. Review every count: enum values, duplicate drafts, the client_documents remap counts (mapped, cleared, not copied by 0059), and the restoration fee-terms counts (`credit_restoration engagements with no locked client_fee_terms`, `... whose legacy fee model is not pay_per_delete`, and the combined review count). A non-zero "no locked terms" count means step 4 is needed.
3. **Cold archive of the retired data.** Dump all 10 retired tables to storage outside the database, for example: `pg_dump --data-only --column-inserts -t bookings -t case_updates -t client_billing_profiles -t client_cases -t client_documents -t dispute_batches -t dispute_letter_templates -t fee_configurations -t sla_definitions -t sla_instances "$DATABASE_URL" > retired-tables-archive.sql`. This includes `client_billing_profiles` and `fee_configurations` (the only record of each client's legacy fee model) and `client_documents` rows that 0059 never copied. Check the file is non-empty and keep it in a restricted cold archive (it holds client PII). **Also export the link columns 0067 drops** (they live on tables that are kept, so the table dump above does not cover them). With `psql "$DATABASE_URL"`: `\copy (SELECT id, billing_profile_id FROM invoices WHERE billing_profile_id IS NOT NULL) TO 'invoices-billing-profile-links.csv' CSV HEADER`, `\copy (SELECT id, batch_id FROM disputes WHERE batch_id IS NOT NULL) TO 'disputes-batch-links.csv' CSV HEADER` and `\copy (SELECT id, batch_id FROM letter_approvals WHERE batch_id IS NOT NULL) TO 'letter-approvals-batch-links.csv' CSV HEADER`. Store the three CSV files in the same restricted archive, next to the dump.
4. **Legacy fee-terms backfill on production, if step 2 shows engagements without locked terms.** This targets production and must happen BEFORE 0067, because the script reads `client_billing_profiles`, which 0067 drops, and this branch deletes the script. Run it from a checkout of `main@4def88e`: `npx tsx scripts/backfill-legacy-fee-terms.ts` (default is a dry run that lists `WOULD INSERT` and some `SKIP` lines). `--apply` needs `ALLOW_BACKFILL_APPLY=1`, and for a non-local host also `--i-know-this-is-not-production`. It refuses to apply when `DATABASE_URL` equals `PRODUCTION_DATABASE_URL` by design, so applying to production is a deliberate owner decision (unset `PRODUCTION_DATABASE_URL` for that one run and review the dry run first). It only locks terms for engagements with a signed, uncancelled agreement whose snapshot matches the flat amount. **The dry run does not list every skipped engagement:** engagements whose agreement was never signed, or whose legacy fee model is not `pay_per_delete`, are skipped silently. Do not use the dry run to count them; use step 5.
5. **Re-run the precheck (gate).** Run `scripts/enum-precheck.ts` again. The "no locked client_fee_terms" count is the number of restoration clients who will have no billable terms after 0067; each needs a new agreement and fee terms through the workspace. Proceed only when that count is understood and accepted.
6. **Set `CRON_SECRET`** (16+ random characters) in Vercel, before the crons run.
7. **Deploy this code first. It works without 0067 applied.** Evidence: a grep over `src`, `db`, `scripts` and `e2e` for the 10 retired table names, `batch_id`, `billing_profile_id`, `billing_status` and `fee_model` finds only comments, log event names, the `/workspace/bookings` page (a Cal.com embed with no DB access) and `scripts/enum-precheck.ts` (which guards every legacy read with `to_regclass`). `db/schema.ts` no longer defines the dropped tables or columns, so no query selects or inserts them, and `drizzle-kit generate` reports no schema changes. Until 0067 runs, the leftover columns are nullable and unused, so inserts succeed. One visible effect before 0067: evidence reads use `client_identity_documents` only, so a dispute that still holds an unmapped legacy `client_documents` id shows no document until 0067 remaps it.
8. **Rehearse 0067 on a fresh Neon branch** taken now (after the backfill), with `npm run db:migrate` and that branch's URL as `DATABASE_URL`. Spot-check `disputes.response_document_id`, `disputes.evidence_document_ids` and `evidence_packets.document_ids` against `client_identity_documents`, and run the precheck again (it prints "retired" for the legacy tables).
9. **Apply 0067 to production** with `npm run db:migrate`. Confirm the first cron runs return 200 in the Vercel cron logs. `payments_enabled` stays off.

Rollback: 0067 cannot be reversed. Recovery is either restoring the Neon snapshot from step 1 (or a later one) (this loses every write made after the snapshot) or, if the migration is not applied yet, reverting the code. The code tolerates both states (before and after 0067), so the app can stay deployed while the migration is held back.

### Review fixes (2026-12-14)

| Finding | Change | Evidence |
|---|---|---|
| M1 audit amount override (money/CROA) | `createInvoice` always prices a Credit Audit from locked `credit_audit` terms. No locked terms: 409 `FEE_TERMS_REQUIRED`. A staff amount that differs from the locked price: 409 `AMOUNT_DIFFERS_FROM_FEE_TERMS`. A matching amount is accepted. Non-integer amounts still 400 `AMOUNT_INVALID`. | `billing-payable-gate.test.ts` (13 tests): new "refuses ... without locked fee terms, even when staff enter an amount" and "rejects a staff amount that differs from the locked credit audit price"; audit log `amount_source` is always `fee_terms`. |
| M2 precheck counts | `scripts/enum-precheck.ts` prints restoration engagements with no locked terms, with a non-`pay_per_delete` legacy fee model, and either. The legacy part is guarded by `to_regclass`. | The three queries ran on a throwaway Postgres seed and returned 1 / 0 / 1 for a seeded restoration engagement without terms. |
| M5 migration session state | The remap is now one self-contained `DO` statement (its own temp table, no `pg_temp` function). Same-client guard, order-preserving JSON-array remap with dedupe, NULL/`[]` clearing, and the skip when `client_documents` is gone are unchanged. | Throwaway Postgres 19, port 55432: (a) empty-DB `replay-migrations.mjs` "Replayed 68 migrations cleanly."; (b) seed then 0067 whole-file twice: results match the table above, 0 retired tables/columns/enums left, no rows deleted; (c) every `--> statement-breakpoint` statement run in its own `psql` session, twice: output identical to (b). `drizzle-kit generate`: no schema changes. |
| M3/M4/L1 rollout | Checklist rewritten above (owner-only, ordered, backfill before 0067, irreversibility stated). | Code-vs-dropped-objects grep recorded in step 6. |
| L1 nudge cron | Skips clients with a sent `progress_report` in `email_send_log` within 6 days (no schema change). `maxDuration = 60` added to the dispute-escalations cron, matching `client-reminders` (the repo convention; no 300 is used anywhere). | `nudge-stalled-clients.test.ts` (2 tests). |
| L2 loader mapping | Test for `loadClientBilling` per-invoice `payable` / `payment_blockers` and the engagement-level mapping. | `src/lib/__tests__/client-billing.test.ts` (2 tests). |
| L3 stale comment | `responseDocumentId` comment now says 0067 remapped legacy ids. | `drizzle-kit generate`: no schema changes. |
| L4 portal copy | "No active service engagement found" in both portal document routes. | `documents-store.test.ts` new test. |
| Re-review N1-N3 | Checklist: dry-run wording corrected (silent skips), precheck re-run gate added (step 5), backfill targets production before the rehearsal branch (steps 4, 8). Invoice form: amount field removed; the server always prices from locked terms. | BillingTab tests; checklist above. |
| CodeRabbit (PR #59), all 11 verified against the code; none rejected | 1 fixed: `RoundInvoicesPanel` has "Void draft" with a reason dialog (existing void endpoint releases the charges). 2 fixed: 0067 copies legacy `file_type` into `client_identity_documents.evidence_type` (free-text column; only police_report, ftc_identity_theft_report, bank_statement, payment_receipt, dispute_letter, only where NULL) as its own `DO` statement before the drops. 3 fixed: 0067 matches DECODED array elements of valid JSON (escaped ids like `"L1"`); the raw `strpos` scan is only the fallback for text that is not a JSON array. 4 fixed: precheck fee-model counts use the newest profile per client (`DISTINCT ON`, `created_at DESC, id DESC`, as the retired `loadFeePlan`). 5 fixed: agreements POST uses Zod + `readJsonBody`; `ENGAGEMENT_REQUIRED` and the client-scoped engagement lookup are kept. 6 fixed: `attachTermsToAgreement` throws `FeeTermsLockedError` for non-draft terms; the route answers 409 `FEE_TERMS_LOCKED_TO_OTHER_AGREEMENT`. 7 fixed: billing GET records `recordSensitiveRead` per distinct client and fails closed (500). 8 fixed: billing POST uses Zod + `readJsonBody`; omitted `type` valid, retired types still 410. 9 fixed: response key is `invoice_number` (only consumer was a test). 10 fixed: `CreateClientModal` checks each upload, toasts on failure, keeps failed files selected and retries against the created client. 11 fixed: rollout step 3 adds a CSV export of the dropped link columns. | New/updated tests: `RoundInvoicesPanel.test.tsx` (+2), `CreateClientModal.test.tsx` (2), `billing-route-validation.test.ts` (5), `agreements-create.test.ts` (+2), `client-fee-terms-store.test.ts`. Throwaway Postgres 19 (port 55432): empty-DB replay "Replayed 68 migrations cleanly."; seeded remap (adds an escaped-id dispute and packet, legacy file_type to evidence_type) applied twice: D6 -> `["I1","N1"]`, P5 -> `["I2","I1"]`, evidence_type police_report / dispute_letter / bank_statement set, an existing evidence_type untouched, 0 retired objects left; per-statement psql sessions give identical output; precheck newest-profile query returned 1 (newest is subscription) then 0 (newest is pay_per_delete). |

Deferred: `loadClientBilling` still calls `loadPayableFacts` once per engagement and once per pending invoice (N+1). Fine at current volumes; batch it if a client accumulates many invoices.

### Follow-ups deferred from the PR #59 re-review (minor UX, not blocking)

- `RoundInvoicesPanel.tsx` ~148: the Void-draft dialog closes even when the void fails, losing the typed reason. Close it only on success. (Pick up in ticket 07.)
- `CreateClientModal.tsx`: after the client is created, a document retry leaves the form fields editable although edits are ignored. Disable them (or show a hint) once the client exists. (Pick up in ticket 07, which reworks client creation.)
- Optional hardening in a future migration is not possible for 0067 once shipped; the evidence_type copy is already scoped to 0059's own copies.

- Full check suite: PR #59 CI run 49353215930 on e64b2e1 passed lint, typecheck, the full Vitest suite (393 files) and `next build`; "Migrations replay on an empty database" passed. Re-review of every fix commit by an independent Opus reviewer: ready.
