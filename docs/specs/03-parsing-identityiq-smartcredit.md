# Spec: Credit Report Parsing and Ingestion (IdentityIQ and SmartCredit)

Status: agreed
Related: [CONTEXT.md](../../CONTEXT.md), [ADR 0003](../adr/0003-fcra-clock-source-of-truth.md), [ADR 0005](../adr/0005-per-bureau-tradeline-records.md), [ADR 0008](../adr/0008-credit-report-connectors.md)

## Problem

Credit report ingestion has six verified blockers that silently drop or corrupt real client data: reports flagged `needs_review` remain permanently half-ingested even after staff approval; `detectBureauDiscrepancies` runs while `parseStatus = 'processing'`, so cross-bureau and timeline findings never fire during import; IdentityIQ silently drops every second account from the same creditor and fails to extract DOFD/removal dates/original creditor from real 4-column tables; the payment history grid emits counts (`{"30":"2"}`) instead of bureau-keyed `{ [bureau]: { "YYYY-MM": code } }`, disabling re-aging and post-chargeoff checks; SmartCredit and 6 other HTML parsers use unanchored substring checks (`includes('30')`, `includes('charge')`) that mark clean cards delinquent and have zero real fixture tests; and `pdf-parser.ts` ignores provider detection, drops most tradeline fields, and fails silently on scanned PDFs.

## Goal

Make IdentityIQ and SmartCredit (both HTML and PDF) credit report ingestion accurate, non-destructive, fixture-tested, and wired cleanly into cross-bureau findings, timelines, and billing proof, while removing all 6 untested speculative HTML parsers.

## User stories and acceptance criteria

### 1. As an operator, I want `needs_review` reports and normal imports to run the complete ingestion and finding pipeline accurately.

- Given an uploaded report that triggers `parserReviewStatus = 'needs_review'`, when staff approves it via `POST /api/workspace/credit-reports/[id]/parser-review`, then negative items, personal info, inquiries, public records, FCRA clocks, cross-bureau/timeline discrepancies, analyses, score history, and `runPostImportBilling` are all populated (zero permanently half-ingested approved reports).
- Given any completed report import, when `analyzeCreditReport` runs, then `parseStatus = 'completed'` is persisted before (or explicitly visible to) `loadComparableTradelines` and `loadTimelineFindings`, so cross-bureau discrepancies, timeline changes, and reinsertion work items are created during ingestion.
- Given a report uploaded for a client with an active `service_engagement`, when imported via `importCreditReport`, then `credit_reports.service_engagement_id` is saved and parsed `reportDate` backfills `credit_reports.report_date` whenever the uploader left the date blank.
- Given a file uploaded with the same SHA-256 content hash as an existing `completed` or `pending`/`processing` non-rejected report for the same client, then the server refuses the duplicate with HTTP 409; if the prior upload has `parseStatus = 'failed'` or `parserReviewStatus = 'rejected'`, re-uploading the same file is permitted.
- Given a report re-parsed via `POST /api/workspace/credit-reports/[id]/parse`, when re-parsed, then staff-added `source = 'manual'` items, live `item_corrections`, and existing `disputes.negative_item_id` links are preserved, and `creditAnalyses` / `creditScoreHistory` rows are updated in place instead of duplicated.

### 2. As an operator, I want IdentityIQ HTML and PDF reports to parse multi-account creditors, 4-column DOFD/removal dates, and bureau-keyed `YYYY-MM` payment history grids accurately.

- Given an IdentityIQ 3-bureau HTML or PDF fixture containing two Chase cards and two Midland collections, when parsed, then every account row is preserved per bureau (zero silent deduplication by creditor name alone) and `accountIdMap` keys on `(creditorName, accountNumber, bureau)`.
- Given a real 4-column IdentityIQ account table (`Label | TransUnion | Experian | Equifax`), when parsed, then each populated bureau emits its own `credit_accounts` row with integer-cent monetary fields (`balance`, `creditLimit`, `highCredit`, `monthlyPayment`, `pastDueAmount`), UTC dates (`dateOpened`, `dateReported`, `dateOfLastPayment`, `dateOfLastActivity`, `dateOfFirstDelinquency`, `bureauStatedRemovalDate`), `accountNumber`, `originalCreditor`, and accurate `accountStatus` (`Closed - Charge Off` -> `'charge_off'`, `Closed - Collection` -> `'collection'`), with empty/dash (`--`, `N/A`) bureau cells omitted without cross-bureau leakage.
- Given an IdentityIQ payment history table, when parsed, then `paymentHistoryGrid` emits the bureau-keyed `{ [bureau]: Record<"YYYY-MM", PaymentCode> }` shape expected by `cross-bureau-findings.ts`, `bureau-grid-model.ts`, `letter-findings.ts`, and `dispute-triage.ts` (including `hstry-co` collection codes) and returns `null`/`undefined` when no payment table exists (never synthesizing `{ OK: '1' }`), enabling `detectReaging`, `lates_after_chargeoff`, and month-level cross-bureau findings to fire.
- Given per-bureau negative item presence detection, when an account is clean on Equifax and derogatory on Experian, then `onEquifax = false` and `onExperian = true` (derived from actual derogatory bureau status, never from `dateOpened` presence alone).

### 3. As an operator, I want SmartCredit HTML and PDF reports to parse cleanly with zero false-positive delinquencies, and I want all 6 untested speculative HTML parsers removed.

- Given a SmartCredit 3-bureau HTML or PDF fixture with clean accounts holding `$300` balances, `$6,000` limits, `03/30/2024` dates, or "charge card" labels, when parsed, then zero clean accounts are flagged delinquent, all 3 bureaus emit separate per-bureau `credit_accounts` rows with `tradelineGroup` and integer-cent balances, negative items retain `accountNumber`, `originalCreditor`, `dateOfFirstDelinquency`, and `bureauStatedRemovalDate`, and `audit-report/route.ts` routes HTML reports through `parseHtmlCreditReport` (not hardcoded `parseIdentityIQReport`).
- Given `pdf-parser.ts` upgraded to `pdf-parse` v2 (with `pdf-parse/worker` for Vercel serverless), when an IdentityIQ PDF or SmartCredit PDF is uploaded, then `detectPdfSource()` routes to the dedicated IdentityIQ or SmartCredit PDF extractor and backfills `credit_reports.source_provider` (per amended ADR 0008).
- Given a scanned/image-only PDF with zero extractable text, when parsed, then ingestion fails with a clear `SCANNED_PDF_UNSUPPORTED` message instead of silently creating a 0-account completed report.
- Given the 6 untested speculative HTML parsers (`privacyguard-parser.ts`, `myscoreiq-parser.ts`, `annualcreditreport-parser.ts`, `transunion-parser.ts`, `experian-parser.ts`, `equifax-parser.ts`), when removed, then unknown provider formats route cleanly to `parserReviewStatus = 'needs_review'` for staff inspection and Item Corrections / Manual Items while keeping `CreditReportConnector` (ADR 0008) intact.
- Given a free AnnualCreditReport upload, when marked `is_annual_disclosure = true` by uploader or source detection, then `credit_reports.is_annual_disclosure` persists so the dispute engine applies the 45-day FCRA reinvestigation clock.

### 4. As an operator, I want report comparison, inquiries, personal info, and public records persisted and compared accurately without silent data loss.

- Given a SmartCredit or IdentityIQ report containing personal info variations, hard inquiries, and public records (bankruptcies, judgments, liens), when ingested, then personal info and inquiries persist for both providers and public records persist in a dedicated `public_records` table (not discarded).
- Given two completed pulls for the same client compared via `GET /api/workspace/clients/[id]/compare-reports`, when computed, then comparison uses per-bureau `tradeline-matching.ts` logic (not `negativeItems.bureau = 'combined'`), decrypts names, applies Effective Values for display, detects single-bureau deletions, and computes per-bureau debt without triple-counting combined rows.
- Given a report referenced by `deletion_charges` (`proof_report_id`, `baseline_report_id`, or `reinsertion_report_id`) or `service_engagements.results_verification_report_id`, when staff attempts `DELETE /api/workspace/credit-reports/[id]`, then the server refuses with HTTP 409 so billing and TSR verification proof cannot be erased.
- Given a plain-text (`.txt`) report upload or Windows browser upload with `file.type === ""` or `application/octet-stream`, then file type validation checks extension plus magic bytes and HTML-escapes plain text before parsing.

## Test seams

- **Fixture-driven parser unit tests (`src/lib/parsers/__tests__/`):** Real anonymized (or strictly structured realistic) IdentityIQ HTML, IdentityIQ PDF, SmartCredit HTML, SmartCredit PDF, and scanned-PDF fixtures asserting exact per-bureau rows, integer-cent fields, DOFD, bureau-keyed `YYYY-MM` payment grids, multi-account creditors, and zero false-positive delinquencies.
- **Ingestion integration tests (real Postgres in `verify-live`):** Full `analyzeCreditReport` -> cross-bureau/timeline findings -> `needs_review` approval -> duplicate hash refusal (and failed/rejected re-upload) -> safe re-parse -> `compare-reports`.

## Decisions that constrain the build

- `pdf-parse` v2 upgrade goes through Shipwright `vet-dependency` and includes the `pdf-parse/worker` serverless test from closed PR #37.
- Keep `deletion-matching.ts` and `reinsertion-check.ts` reading raw parsed values only (never Effective Values).
- Consolidate duplicate report-comparison code (`credit-report-pull-comparison.ts` / `report-comparison.ts`) onto `tradeline-matching.ts` and remove dead normalization wrappers.

## Out of scope

- Live credential-based or partner-API auto-pull connectors for IdentityIQ or SmartCredit (kept ready behind ADR 0008).
- OCR engine integration for scanned PDFs (explicit `SCANNED_PDF_UNSUPPORTED` error is sufficient).
- AI-assisted fallback parser for unknown formats (deferred; unknown formats route to `needs_review` + Item Corrections / Manual Items).

## Open questions

- Owner to share one anonymized IdentityIQ (HTML/PDF) and one anonymized SmartCredit (HTML/PDF) sample if available, so fixture tests verify real production markup before `verify-live`.
