# 10: Fix ingestion pipeline bugs, safe re-parse, duplicate detection, public records, and per-bureau report comparison

Status: 10a built; pending review (10b not started)
Branch: `feat/ticket-10a-ingestion` (from main 70582fe). Not pushed.

> **Split.** This ticket is built in two parts. **10a** (this branch) covers items 1, 2, 3, 4, 5, 7, 8 and 10 of the plan: ingestion pipeline, findings timing, engagement id and report date, migration 0070, duplicate uploads, delete protection, SmartCredit persistence and upload checks. **10b** covers item 6 (non-destructive re-parse) and item 9 (per-bureau comparison). Criteria below that belong to 10b stay open.

Spec: [03-parsing-identityiq-smartcredit.md](../../specs/03-parsing-identityiq-smartcredit.md#1-as-an-operator-i-want-needs_review-reports-and-normal-imports-to-run-the-complete-ingestion-and-finding-pipeline-accurately)
Blocked by: 03, 04
Size: medium

## Goal

Fix the core report ingestion pipeline so `needs_review` approvals complete full ingestion, cross-bureau/timeline findings actually fire during import, `service_engagement_id` and `report_date` persist, re-parsing is non-destructive, duplicates are blocked cleanly, public records are stored, and report comparison runs per bureau without triple-counting debt.

## Owner decisions (2026-12-18)

- `public_records` encrypted columns: `court_name`, `reference_number`, `plaintiff`.
- Import stamps `credit_reports.service_engagement_id` only with the client's single active `credit_restoration` engagement; otherwise null (a `credit_audit` stamp would make deletion detection skip the report as `not_pay_per_delete`).
- A report stuck in `parse_status = 'processing'` may be claimed again once it has been processing for more than 30 minutes. `credit_reports` had no `updated_at` or processing-start column, so migration 0070 adds `parse_started_at`.

## Done when

Evidence is from the 10a branch. "Seam tests" means Vitest at the route or store boundary with a mocked database; "real Postgres" means the throwaway local cluster (port 55432, migrations 0000 to 0070 replayed, SQL mirrored in psql because no Node Postgres driver is installed).

- [x] **(10a)** Approving a `needs_review` report via `POST /api/workspace/credit-reports/[id]/parser-review` completes the full ingestion pipeline (negative items, personal info, inquiries, public records, FCRA clocks, cross-bureau/timeline discrepancies, analyses, score history, `runPostImportBilling`) instead of leaving an approved report empty.
  - Check: `analyzeCreditReport(id, { reviewDecision: 'approved', claimed: true })` on a report the gate would hold. Observed (seam tests, `credit-analysis-ingestion.test.ts`): negative item, analysis and score-history rows written, loaders run, billing called exactly once; without the option the same report is still held. Route test (`parser-review.test.ts`): ingestion runs once, route does not call billing itself, a second approval does nothing, a rejected-then-approved report only re-runs billing, a failed ingestion returns a generic 500. Store test: approval claims the report in the same transaction; claim refusal gives 409 `REPORT_PROCESSING`.
  - Not done: no live app or real-Postgres run of the full pipeline.
- [x] **(10a)** `analyzeCreditReport` marks `parseStatus = 'completed'` before `loadComparableTradelines` and `loadTimelineFindings`, so cross-bureau discrepancies, timeline findings and reinsertion work items are created during ingestion.
  - Check: seam test records that the report update `{ parseStatus: 'completed' }` precedes the loader call; a loader failure afterwards still marks the report `failed` and skips billing. Known window: between that update and the final update the report is `completed` with `parser_review_status` still `needs_review`; billing reads only `approved`.
- [x] **(10a)** `importCreditReport` saves `credit_reports.service_engagement_id` (the client's single active `credit_restoration` engagement, else null) and `analyzeCreditReport` backfills `credit_reports.report_date` from the parsed `bureauSummary` dates when blank.
  - Check: `import.test.ts` (stamped, null when none or several active, caller's id kept) and `credit-analysis-ingestion.test.ts` / `credit-analysis-persistence.test.ts` (single-bureau date, latest for combined, never overwrites a staff-entered date, runs before billing).
- [x] **(10a)** Schema + migration 0070 add `credit_reports.file_hash` (SHA-256) and `public_records`; uploading a duplicate file hash for the same client returns HTTP 409 when a prior non-failed/non-rejected report matches, while re-upload is allowed if the prior report is `failed` or `rejected`.
  - Check: real Postgres: duplicate refused for a live report with SQLSTATE 23505 on `credit_reports_client_file_hash_live_key`; allowed after the prior copy failed, after it was rejected, for another client, and for null hashes; claiming a failed report while a live copy exists is refused with 23505. Seam tests: pre-check 409 stores nothing; a concurrent 23505 returns 409 and deletes the orphaned R2 object; the parse route returns 409 (not 500) for a failed or rejected report that collides with a newer duplicate.
- [ ] **(10b)** Re-parsing (`POST /api/workspace/credit-reports/[id]/parse`) preserves `source = 'manual'` items, live `item_corrections`, and `disputes.negative_item_id` links, and updates `creditAnalyses`/`creditScoreHistory` in place without duplicating rows.
  - Open: item 6 belongs to 10b. 10a only adds `credit_analyses.credit_report_id` with a partial unique index and writes the analysis as an upsert on it (`ON CONFLICT ... DO UPDATE`, verified on real Postgres), so a re-parse no longer adds a second analysis row. Re-parse still deletes and rebuilds negative items, so manual items, corrections and dispute links are not yet preserved, and score history still gets a new row each parse.
- [x] **(10a)** `DELETE /api/workspace/credit-reports/[id]` returns HTTP 409 when referenced by `deletion_charges` (`proof_report_id`, `baseline_report_id`, `reinsertion_report_id`, any status) or `service_engagements.results_verification_report_id`, and cleans up `fcra_compliance_items` (and consumer profile rows) when deletion is allowed.
  - Check: seam tests (`delete-and-read-audit.test.ts`): 409 for a charge and for an engagement, nothing deleted, no audit row, no R2 delete; delete order is compliance items, negative items, accounts, consumer profiles, report. Real Postgres: the transaction's `SELECT ... FOR UPDATE` on the report blocks a concurrent `deletion_charges` insert (it waited about 3 s, then failed its foreign key, leaving no orphan charge), and when the charge committed first the delete's check sees it after taking the lock.
- [x] **(10a)** `src/lib/credit-analysis.ts` persists `personalInfoDisputes`, `inquiryDisputes`, and `public_records` for both IdentityIQ and SmartCredit (not IdentityIQ-only).
  - Check: seam tests: a plain SmartCredit-style result stores inquiry and personal-info rows (values encrypted); IdentityIQ-built lists are used as before; public records are stored one row per reporting bureau for any provider that returns them, and cleared on re-parse. Limit: the parsers only supply type, status and per-bureau filing dates, so `court_name`, `reference_number`, `plaintiff` and `amount` are stored as null until a parser extracts them (the columns and encryption are in place). SmartCredit's parser does not extract public records at all yet.
- [ ] **(10b)** `GET /api/workspace/clients/[id]/compare-reports` and `report-comparison.ts` unify on per-bureau `tradeline-matching.ts` (retiring redundant `credit-report-pull-comparison.ts` / dead normalization wrappers), decrypt names, apply Effective Values for display, detect single-bureau deletions, and sum debt without triple-counting per-bureau rows.
  - Open: item 9 belongs to 10b.
- [x] **(10a)** File upload accepts Windows empty/`application/octet-stream` MIME with extension + magic-byte checks, rejects invalid `reportDate` with 400, and HTML-escapes `.txt` inputs before parsing.
  - Check: `file-upload.test.ts` and `credit-report-upload-route.test.ts`: type comes from the extension; a declared type that contradicts it is refused; PDF header, HTML markup and no-NUL checks; invalid date gives 400 `Invalid report date.` and stores nothing; `credit-analysis-ingestion.test.ts` shows `<script>` and `&"'` escaped before the `<pre>` wrap.
- [ ] Tests cover `needs_review` approval completion, cross-bureau/timeline firing on ingestion, duplicate hash 409 + failed re-upload, non-destructive re-parse, delete protection, and per-bureau comparison, and the full check suite passes.
  - Partly done: the 10a cases above are covered. Open: non-destructive re-parse and per-bureau comparison tests (10b). Checks run for 10a: lint on touched files, typecheck by directory (see below), `vitest run src/__tests__ src/lib src/components` (433 files, 4113 tests, all passing). Not run on this machine: `npm run build`, `npm run test`, `npm run test:fast`, Playwright, and the single-process `npm run typecheck` (the TypeScript compiler runs out of memory on the whole project here, with or without these changes), so the full suite is not claimed.

## Notes

- Key files: `src/lib/credit-analysis.ts`, `src/lib/parser-review-store.ts`, `src/lib/credit-report-connectors/import.ts`, `src/lib/credit-report-connectors/file-upload.ts`, `src/lib/report-comparison.ts`, `src/app/api/workspace/credit-reports/[id]/route.ts`.
