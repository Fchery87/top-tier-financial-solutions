# 12: Harden SmartCredit parser, upgrade pdf-parse v2 with provider routing, and prune speculative parsers

Spec: [03-parsing-identityiq-smartcredit.md](../../specs/03-parsing-identityiq-smartcredit.md#3-as-an-operator-i-want-smartcredit-html-and-pdf-reports-to-parse-cleanly-with-zero-false-positive-delinquencies-and-i-want-all-6-untested-speculative-html-parsers-removed)
Blocked by: 10
Size: medium

## Goal

Rebuild SmartCredit HTML parsing with zero false-positive delinquencies, upgrade `pdf-parse` to v2 with dedicated IdentityIQ and SmartCredit PDF extractors plus scanned-PDF error detection, add the `is_annual_disclosure` flag, and delete all 6 untested speculative HTML parsers.

## Done when

- [ ] Run Shipwright `vet-dependency` and upgrade `pdf-parse` to v2 (`2.4.5+`) with `require('pdf-parse/worker')` for Vercel serverless bundling and the forked-pool PDF text extraction regression test.
- [ ] `src/lib/parsers/smartcredit-parser.ts` parses dedicated status fields with word-boundary regexes (checking `collection`/`charge_off` before `closed`; zero false positives on `$300` balance, `$6,000` limit, `03/30/2024` dates, or "charge card"), emits per-bureau `credit_accounts` with `tradelineGroup`, and preserves `accountNumber`, `originalCreditor`, `dateOfFirstDelinquency`, and `bureauStatedRemovalDate` on negative items.
- [ ] `src/lib/parsers/pdf-parser.ts` routes `detectPdfSource()` output to dedicated IdentityIQ PDF and SmartCredit PDF extractors, backfills `credit_reports.source_provider` (per amended ADR 0008), never copies one generic score into all three bureaus, and rejects image-only/empty-text PDFs with `SCANNED_PDF_UNSUPPORTED`.
- [ ] `src/lib/parsers/detect-source.ts` weights provider-specific signatures over generic bureau URLs/score labels and applies HTML/PDF-specific signatures to `source` and `confidence`; `src/app/api/workspace/clients/[id]/audit-report/route.ts` uses `parseHtmlCreditReport` instead of hardcoding `parseIdentityIQReport`.
- [ ] All 6 untested speculative HTML parsers (`privacyguard-parser.ts`, `myscoreiq-parser.ts`, `annualcreditreport-parser.ts`, `transunion-parser.ts`, `experian-parser.ts`, `equifax-parser.ts`) are deleted; unknown formats route cleanly to `parserReviewStatus = 'needs_review'`.
- [ ] Migration adds `credit_reports.is_annual_disclosure` boolean (default `false`), settable at upload or by AnnualCreditReport source detection.
- [ ] Fixture tests cover SmartCredit HTML, SmartCredit PDF, IdentityIQ PDF, scanned PDF refusal, unknown-source `needs_review`, and source detection accuracy, and the full check suite passes.

## Notes

- Check `src/lib/parsers/html-parser.ts` and `src/lib/parsers/__tests__/source-routing.test.ts` when pruning the 6 speculative parsers.
