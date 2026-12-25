# 19: Build Creditor/Collector Address Book and FDCPA, Goodwill, Pay-for-Delete, and Cease-and-Desist strategies

Spec: [05-pdf-packets-mail-connector-and-dispute-parity.md](../../specs/05-pdf-packets-mail-connector-and-dispute-parity.md#4-as-an-operator-i-want-a-creditorcollector-address-book-and-proper-fdcpa-goodwill-pay-for-delete-and-cease-and-desist-workflows)
Blocked by: 13, 14
Size: medium

## Goal

Give staff a real Creditor/Collector Address Book (eliminating blank non-bureau addresses) and dedicated, legally compliant letter strategies for FDCPA § 1692g debt validation (with 30-day dunning tracking), goodwill, pay-for-delete, cease and desist, and courtesy direct disputes.

## Done when

- [x] Migration adds `creditor_addresses` table (normalized name, entity type `furnisher`/`collector`, street, city, state, zip, notes) and an optional `dunning_notice_date` column on `disputes`, plus a seed helper for common major furnishers and debt collectors.
- [x] `/workspace/settings` (and inline lookup/create during dispute creation) lets staff search, create, and edit creditor/collector mailing addresses.
- [x] Non-bureau dispute generation (`debt_validation`, `goodwill`, `pay_for_delete`, `cease_desist`, manual `direct_dispute`) resolves the recipient's full street/city/state/zip from `creditor_addresses` or inline request fields, refusing with HTTP 400 `RECIPIENT_ADDRESS_REQUIRED` if missing (never printing `${creditorName}\nCredit Dispute Department` with no street address).
- [x] `src/lib/letter-rendering/build-dispute-letter-prompt.ts` and fallback templates implement distinct deterministic strategies for `debt_validation` (FDCPA 15 U.S.C. § 1692g, tracking optional `dunning_notice_date` 30-day window), `goodwill`, `pay_for_delete`, `cease_desist`, and courtesy `direct_dispute`, and never inject bureau reinvestigation / MOV demands or `FCRA § 623(a)(8)` claims into non-bureau letters (ADR 0004).
- [x] Unhappy paths handled: missing recipient address returns HTTP 400; invalid ZIP/state fails Zod validation; `debt_validation` with `dunning_notice_date` older than 30 days warns staff in the wizard that more than 30 days have passed since the recorded notice date; the warning is printed in no letter and given to no AI prompt (changed by owner decision, 2026-12-22).
- [x] Tests cover address book CRUD, `RECIPIENT_ADDRESS_REQUIRED` 400 refusal, each non-bureau prompt/fallback strategy, and ADR 0004 lint compliance, and the full check suite passes.
  - Evidence: `creditor-address-book.test.ts`, `creditor-addresses.test.ts`, `non-bureau-recipient-address.test.ts`, `recipientStrategies.test.tsx`. CI runs the full suite and the build, green on `main` at `460c924`.

## Notes

- Verify `generateMultiItemFallbackLetter` also respects `targetRecipient` and `methodology` instead of unconditionally emitting FCRA reinvestigation/MOV language.
- Collection notice date field in the wizard (audit batch D2): design mode INHERIT. Source: the labelled fields and inline status text of `StepConfigure.tsx` under `docs/DESIGN-SYSTEM.md`. Shown for the debt_validation strategy only, sent date-only as `dunningNoticeDate`, never a future date.
- The elapsed-window notice counts New York calendar days and says more than 30 days have passed since the recorded notice date. It does not call the window elapsed: the legal window runs from the day the client received the notice. It is a staff warning only: letters and prompts carry neither the date nor the flag, and a lint blocks a company letter that says where the window stands (changed by owner decision, 2026-12-22).
- Correction (2026-12-22, live browser check): the ticks above for non-bureau generation held for the API only. The dispute wizard sent `debt_validation` with a bureau recipient, which produced an ordinary bureau letter, and it could not select a collector or goodwill letter at all. Fixed the same day: the recipient decides the offered strategies (`target_recipients` in `config/dispute-strategies.yaml`, now including `pay_for_delete`, `cease_desist` and `direct_dispute`), a creditor or collector strategy sent to a bureau is refused with 400, and `recipientStrategies.test.tsx` carries the wizard's payload into the letter. The client profile's Disputes tab offered a "Goodwill Letter" dispute type with a bureau recipient. Fixed the same day: the dispute type decides the recipient there, a goodwill letter starts with an empty reason box and states no reason code, and `quickFormLetters.test.tsx` carries the form into the letter.
- Recipient row in the wizard: design mode INHERIT. Source: the existing option rows and advisory block of `StepConfigure.tsx`.
- Ticket complete, 2026-12-24.
