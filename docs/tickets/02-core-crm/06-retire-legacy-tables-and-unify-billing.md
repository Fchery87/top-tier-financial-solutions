# 06: Retire legacy billing, case, and SLA tables, unify Billing tab, and schedule crons

Spec: [02-core-crm-and-bloat-removal.md](../../specs/02-core-crm-and-bloat-removal.md#5-as-an-operator-i-want-one-unified-pay-per-deletion-plus-demand-draft-billing-flow-and-scheduled-automated-reminders)
Blocked by: 05
Size: medium
Status: built (pending review)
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
- [ ] Tests cover per-deletion lock enforcement without `client_billing_profiles`, `GET` cron routes, unified `BillingTab`, and strict migration replay, and the full check suite passes.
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

### Owner rollout checklist (never against production `DATABASE_URL` from an agent)

1. If `scripts/backfill-legacy-fee-terms.ts` was never run in production, run it from `main@4def88e` before deploying this branch. This branch deletes it, and `client_billing_profiles` is dropped by 0067.
2. Take a Neon branch or snapshot of production.
3. Run `npx tsx scripts/enum-precheck.ts` against it (read-only). Record the remap counts and confirm the number of cleared references is acceptable.
4. Apply 0067 on the Neon branch first. Spot-check `disputes.response_document_id`, `disputes.evidence_document_ids` and `evidence_packets.document_ids` against `client_identity_documents`.
5. Deploy the app and apply 0067 to production together. The new code does not read the dropped tables, and the old code fails without them.
6. Set `CRON_SECRET` (16+ random characters) in Vercel before the crons are scheduled. Confirm the first runs return 200 in the Vercel cron logs.
7. `payments_enabled` stays off. Demand Drafts and ACH (ADR 0007), the CROA gates, the Cancellation Window and the billing locks were not relaxed.
