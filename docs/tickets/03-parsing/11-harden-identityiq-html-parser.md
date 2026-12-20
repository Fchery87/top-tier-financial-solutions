# 11: Harden IdentityIQ HTML parser for multi-account creditors, 4-column tables, and payment history grids

Status: done
Branch: `feat/ticket-11-identityiq-parser` (from main be046b9)

Spec: [03-parsing-identityiq-smartcredit.md](../../specs/03-parsing-identityiq-smartcredit.md#2-as-an-operator-i-want-identityiq-html-and-pdf-reports-to-parse-multi-account-creditors-4-column-dofdremoval-dates-and-bureau-keyed-yyyy-mm-payment-history-grids-accurately)
Blocked by: 10
Size: medium

## Goal

Fix all verified IdentityIQ HTML parser bugs so multi-account creditors, 4-column DOFD/removal dates/original creditor, accurate statuses, bureau-keyed `YYYY-MM` payment grids, and per-bureau derogatory presence parse cleanly against realistic fixtures.

## Done when

- [x] No dedup by `creditorName` alone (table parsing and `calculateIIQSummary`); account linking keys on (creditor, account number, bureau). Verified: fixture keeps 5 tradelines / 11 bureau rows and summary counts 5; ingestion test links a charge-off to the second of two Chase accounts (fails on the old name-only derogatory match). The `accountIdMap` named here had already become `storedAccounts` matching on creditor + number + bureau.
- [x] 4-column cells read per bureau (DOFD, removal date, original creditor, account number, cents, UTC dates); "Closed - Charge Off" -> `charge_off`, "Closed - Collection" -> `collection`; `--`/`N/A` cells never leak. Verified by fixture tests; a table row now overrides the free-text fallback, which leaked TransUnion's DOFD into Equifax.
- [x] Grid is `{ [bureau]: Record<"YYYY-MM", code> }` including `hstry-co` -> `COL`, omitted when there is no table or no codes. Verified by fixture tests driving `detectReaging`, `lates_after_chargeoff` and the month-level cross-bureau finding. The old reader also mapped the Year row to TransUnion.
- [x] One negative item per derogatory bureau per tradeline; presence from each bureau's derogatory status. Verified by fixture tests (7 unique items; Capital One clean on Equifax -> `onEquifax = false`).
- [x] Realistic anonymized fixture tests plus the full suite: lint, typecheck, `npm run test` (442 files / 4,277 tests) and `next build --webpack` pass. Turbopack `npm run build` cannot run in a worktree whose `node_modules` is a junction; CI builds it.
- Review (Opus, 3 rounds; fixes by Sonnet): items link by `tradelineGroup` because real IdentityIQ masks show only the leading digits (two same-issuer cards can print identical masks); a clean bureau can never become an item (per-bureau derogatory status overrides the raw-status check); stored rows are grouped by tradeline + type + DOFD + removal date so no row carries another bureau's type or FCRA dates (ADR 0003). Final verdict: approve with nits.
- Local check on 2 real IdentityIQ reports (git-ignored `docs/sample-reports/`, never committed): tradelines 18->20 of 20 and 8->30 of 30; negative items 70->43 and 34->73, one per derogatory bureau, all with account numbers; 33 and 54 month-keyed grids (was 0).

## Notes

- Primary files: `src/lib/parsers/identityiq-parser.ts`, `src/lib/credit-negative-item-bureau-presence.ts`, `src/lib/credit-analysis.ts`, `src/lib/parsers/__tests__/identityiq-parser.test.ts`.
- Keep `paymentHistoryGrid` bureau-keyed (`{ transunion?: ..., experian?: ..., equifax?: ... }`) so `cross-bureau-findings.ts`, `bureau-grid-model.ts`, `letter-findings.ts`, and `dispute-triage.ts` consume it seamlessly.
- IdentityIQ PDF routing/extraction is handled by ticket 12 (`detectPdfSource`); this ticket covers the HTML parser.
