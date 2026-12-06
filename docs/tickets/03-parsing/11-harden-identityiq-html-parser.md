# 11: Harden IdentityIQ HTML parser for multi-account creditors, 4-column tables, and payment history grids

Spec: [03-parsing-identityiq-smartcredit.md](../../specs/03-parsing-identityiq-smartcredit.md#2-as-an-operator-i-want-identityiq-html-and-pdf-reports-to-parse-multi-account-creditors-4-column-dofdremoval-dates-and-bureau-keyed-yyyy-mm-payment-history-grids-accurately)
Blocked by: 10
Size: medium

## Goal

Fix all verified IdentityIQ HTML parser bugs so multi-account creditors, 4-column DOFD/removal dates/original creditor, accurate statuses, bureau-keyed `YYYY-MM` payment grids, and per-bureau derogatory presence parse cleanly against realistic fixtures.

## Done when

- [ ] `src/lib/parsers/identityiq-parser.ts` stops deduplicating accounts by `creditorName` alone (both in table parsing and `calculateIIQSummary`), and `accountIdMap` in `credit-analysis.ts` keys on `(creditorName, accountNumber, bureau)`.
- [ ] Real 4-column IdentityIQ tables (`Label | TransUnion | Experian | Equifax`) extract per-bureau DOFD, estimated removal date, original creditor, account number, integer-cent balances/limits/past-due, UTC dates, and `accountStatus` (checking `collection` and `charge_off` before `closed` so `"Closed - Charge Off"` -> `'charge_off'`) directly from cell columns with zero cross-bureau leakage and clean handling of `--`/`N/A` cells.
- [ ] Payment history extraction emits bureau-keyed `{ [bureau]: Record<"YYYY-MM", PaymentCode> }` (including `hstry-co` collection codes) and omits the grid when no payment history table exists (never synthesizing `{ OK: '1' }`), verified to trigger `detectReaging`, `lates_after_chargeoff`, and month-level `cross-bureau-findings`.
- [ ] Negative item extraction eliminates duplicate emission between `derogatoryAccounts` and `accounts` loops, and `src/lib/credit-negative-item-bureau-presence.ts` sets `onTransunion`/`onExperian`/`onEquifax` from each bureau's actual derogatory status rather than `dateOpened` presence.
- [ ] Realistic anonymized 4-column IdentityIQ HTML fixture tests verify two Chase cards, two Midland collections, per-bureau DOFD/removal dates, `"Closed - Charge Off"`, bureau-keyed `YYYY-MM` grids, and clean-vs-derogatory single-bureau presence, and the full check suite passes.

## Notes

- Primary files: `src/lib/parsers/identityiq-parser.ts`, `src/lib/credit-negative-item-bureau-presence.ts`, `src/lib/credit-analysis.ts`, `src/lib/parsers/__tests__/identityiq-parser.test.ts`.
- Keep `paymentHistoryGrid` bureau-keyed (`{ transunion?: ..., experian?: ..., equifax?: ... }`) so `cross-bureau-findings.ts`, `bureau-grid-model.ts`, `letter-findings.ts`, and `dispute-triage.ts` consume it seamlessly.
