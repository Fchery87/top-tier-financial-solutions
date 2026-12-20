# 12: Harden SmartCredit parser, upgrade pdf-parse v2 with provider routing, and prune speculative parsers

Status: done
Branch: `feat/ticket-12-smartcredit-pdf-parse` (from main 0273a0f)

Spec: [03-parsing-identityiq-smartcredit.md](../../specs/03-parsing-identityiq-smartcredit.md#3-as-an-operator-i-want-smartcredit-html-and-pdf-reports-to-parse-cleanly-with-zero-false-positive-delinquencies-and-i-want-all-6-untested-speculative-html-parsers-removed)
Blocked by: 10
Size: medium

## Goal

Rebuild SmartCredit HTML parsing with zero false-positive delinquencies, upgrade `pdf-parse` to v2 with dedicated IdentityIQ and SmartCredit PDF extractors plus scanned-PDF error detection, add the `is_annual_disclosure` flag, and delete all 6 untested speculative HTML parsers.

## Done when

- [x] `vet-dependency` run and `pdf-parse` pinned at `2.4.5` (lockfile included). Verdict ok: same npm maintainer as v1 (the source moved from GitLab `autokent` to GitHub `mehmet-kozan`), Apache-2.0, about 13M downloads a week, no install scripts. Its two dependencies (`pdfjs-dist` 5.4.296 from mozilla/pdf.js and `@napi-rs/canvas` 0.1.80 with prebuilt platform binaries) have no OSV advisories. `npm audit` shows only older advisories in unrelated packages. The lockfile drops only optional peer dependencies that were never installed. `src/lib/parsers/pdf-text.ts` requires `pdf-parse/worker` before `pdf-parse`; `next.config.ts` already lists both packages in `serverExternalPackages`. Regression test: a separate Node process (as a serverless function loads it) extracts text from a real PDF (`pdf-routing.test.ts`).
- [x] SmartCredit HTML: statuses come only from dedicated status fields, with whole-word patterns, collection and charge-off checked before closed. Verified by tests: no delinquency from `$300`, `$6,000`, `03/30/2024` or "charge card"; "Closed - Charged Off" reads as a charge-off; "Recollection" is not a collection. One account per reporting bureau with `tradelineGroup`; negative items keep account number, original creditor, DOFD and removal date. Impossible dates are rejected. The old free-text scans of negative sections, which matched any capitalised word near a dollar amount, were removed.
- [x] PDF routing: `detectPdfSource()` sends IdentityIQ and SmartCredit text to a three-bureau extractor (`pdf-report-extractors.ts`) that gives per-bureau accounts, scores, negative items and inquiries. A row whose cells do not line up one to one with the bureau columns is skipped, not guessed. Import fills a blank `credit_reports.source_provider` from the parsed content and never overwrites a recorded one (ADR 0008 already describes this). A score with no bureau name is no longer copied to all three bureaus. A PDF with no readable text fails with `SCANNED_PDF_UNSUPPORTED`: stored as the report's `parse_error`, and the parse route answers 422 with that code.
- [x] `detect-source.ts` weighs signatures: a provider's own name or domain 3, loose phrases 2, generic bureau URLs, product names and score labels 1. Confidence comes only from provider-specific weight, so generic bureau marks alone stay `low`. HTML meta/stylesheet/script marks and PDF header lines now count toward `source` and `confidence`. The audit-report route uses `parseHtmlCreditReport`.
- [x] The 6 speculative parsers and their 3 tests are deleted. A report from any source without a dedicated parser is held as `needs_review` ("No dedicated parser for this report format"). If a dedicated parser throws, the generic fallback is marked `low` confidence. `CreditReportConnector` is unchanged.
- [x] Migration `0071_annual_disclosure_flag.sql` adds `credit_reports.is_annual_disclosure` (boolean, not null, default `false`). It is set by the new upload checkbox (`is_annual_disclosure` form field), by upload detection of an AnnualCreditReport HTML file, and at import when the parsed content is detected as AnnualCreditReport. The 45-day clock that uses the flag is ticket 14. Applied only to the dev database; production needs a separate owner decision.
- [x] Tests (synthetic fixtures) cover SmartCredit HTML (`smartcredit-three-bureau.test.ts` plus the reworked `smartcredit-parser.test.ts`), SmartCredit PDF, IdentityIQ PDF, scanned-PDF refusal, separate-process extraction, unknown-source `needs_review`, source-provider backfill, the annual flag and detection accuracy. The new SmartCredit and detection tests fail on main 0273a0f. The two real IdentityIQ HTML reports still route to `identityiq` at high confidence with ticket 11's counts (20 and 30 tradelines; 43 and 73 negative items). Lint, typecheck, `npm run test` (441 files / 4,317 tests) and `npm run build` pass.

**Not verified on a real file:** no real SmartCredit report (HTML or PDF) and no real IdentityIQ PDF was available, so those readers are checked only against synthetic layouts that follow the IdentityIQ HTML structure. A real file in `docs/sample-reports/` (git-ignored) should be run through them before relying on them.

## Notes

- Check `src/lib/parsers/html-parser.ts` and `src/lib/parsers/__tests__/source-routing.test.ts` when pruning the 6 speculative parsers.
