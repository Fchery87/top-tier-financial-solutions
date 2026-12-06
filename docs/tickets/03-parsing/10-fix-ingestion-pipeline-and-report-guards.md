# 10: Fix ingestion pipeline bugs, safe re-parse, duplicate detection, public records, and per-bureau report comparison

Spec: [03-parsing-identityiq-smartcredit.md](../../specs/03-parsing-identityiq-smartcredit.md#1-as-an-operator-i-want-needs_review-reports-and-normal-imports-to-run-the-complete-ingestion-and-finding-pipeline-accurately)
Blocked by: 03, 04
Size: medium

## Goal

Fix the core report ingestion pipeline so `needs_review` approvals complete full ingestion, cross-bureau/timeline findings actually fire during import, `service_engagement_id` and `report_date` persist, re-parsing is non-destructive, duplicates are blocked cleanly, public records are stored, and report comparison runs per bureau without triple-counting debt.

## Done when

- [ ] Approving a `needs_review` report via `POST /api/workspace/credit-reports/[id]/parser-review` completes the full ingestion pipeline (negative items, personal info, inquiries, public records, FCRA clocks, cross-bureau/timeline discrepancies, analyses, score history, `runPostImportBilling`) instead of leaving an approved report empty.
- [ ] `analyzeCreditReport` marks `parseStatus = 'completed'` before (or explicitly visible to) `loadComparableTradelines` and `loadTimelineFindings` so cross-bureau discrepancies, timeline findings, and reinsertion work items are created during ingestion.
- [ ] `importCreditReport` saves `credit_reports.service_engagement_id` (from client's active engagement) and `analyzeCreditReport` backfills `credit_reports.report_date` from parsed report dates when blank.
- [ ] Schema + migration add `credit_reports.file_hash` (SHA-256) and `public_records` table; uploading a duplicate file hash for the same client returns HTTP 409 when a prior non-failed/non-rejected report matches, while permitting re-upload if the prior report is `failed` or `rejected`.
- [ ] Re-parsing (`POST /api/workspace/credit-reports/[id]/parse`) preserves `source = 'manual'` items, live `item_corrections`, and `disputes.negative_item_id` links, and updates `creditAnalyses`/`creditScoreHistory` in place without duplicating rows.
- [ ] `DELETE /api/workspace/credit-reports/[id]` returns HTTP 409 when referenced by `deletion_charges` (`proof_report_id`, `baseline_report_id`, `reinsertion_report_id`) or `service_engagements.results_verification_report_id`, and cleans up `fcra_compliance_items` when deletion is allowed.
- [ ] `src/lib/credit-analysis.ts` persists `personalInfoDisputes`, `inquiryDisputes`, and `public_records` for both IdentityIQ and SmartCredit (not IdentityIQ-only).
- [ ] `GET /api/workspace/clients/[id]/compare-reports` and `report-comparison.ts` unify on per-bureau `tradeline-matching.ts` (retiring redundant `credit-report-pull-comparison.ts` / dead normalization wrappers), decrypt names, apply Effective Values for display, detect single-bureau deletions, and sum debt without triple-counting per-bureau rows.
- [ ] File upload accepts Windows empty/`application/octet-stream` MIME with extension + magic-byte checks, rejects invalid `reportDate` with 400, and HTML-escapes `.txt` inputs before parsing.
- [ ] Tests cover `needs_review` approval completion, cross-bureau/timeline firing on ingestion, duplicate hash 409 + failed re-upload, non-destructive re-parse, delete protection, and per-bureau comparison, and the full check suite passes.

## Notes

- Key files: `src/lib/credit-analysis.ts`, `src/lib/parser-review-store.ts`, `src/lib/credit-report-connectors/import.ts`, `src/lib/credit-report-connectors/file-upload.ts`, `src/lib/report-comparison.ts`, `src/app/api/workspace/credit-reports/[id]/route.ts`.
