# Phase 4 Release Notes: Import and Dispute Experience

Owner checklist. These steps can only be done by the owner. Do them in order.

Phase 4 was built with mocked tests only. Nothing was verified against a real database or in a browser. The browser check in section 3 has NOT been done.

Spec: `docs/superpowers/specs/2026-11-27-import-and-disputes-design.md`. Connector decision: `docs/adr/0008-credit-report-connectors.md`.

## 1. What shipped

- Item corrections. Staff can fix one field of a parsed item. The correction is stored beside the parsed value with who, when and why. The parsed value never changes, and a correction can be reverted. Letters, the wizard and staff views read the corrected (effective) value.
- Manual items. Staff can add a negative item the parser missed. It is marked as manual and starts in review.
- Not disputing. Staff can mark an item as not disputing, with a reason. The item cannot be added to the round, and generate-letter, POST disputes and quick re-dispute refuse it with `NOT_DISPUTABLE`. The escalation runner skips it.
- Bureau grid. The Reports tab shows one row per account with a column per bureau, paging 60 rows at a time, with filters and search. Rows expand to show history, findings, disputes and corrections. "Differs" and "corrected" labels mark rows. Account numbers are masked in the data the grid sends to the browser.
- Next-round list and tray. "Dispute this" adds an item and its bureaus to the engagement's draft dispute cycle. A tray on the Reports tab shows the counts. There is at most one draft cycle per engagement.
- Wizard prefill. "Review and generate letters" opens the dispute wizard on the configure step with the round's items, bureaus and reasons selected. Generating letters moves the cycle to `ready`. Sending a dispute moves it to `sent`, and an old wizard link to a used round shows "This round list was already used".
- Credit report connectors. Report import goes through `importCreditReport` and a connector registry. File upload is the only connector. The upload behaves as before. See ADR 0008.

Billing is unchanged. Deletion matching, reinsertion checks and billing proof read original parsed values, never corrections.

## 2. Deploy ordering

1. Deploy this branch's code and apply migration 0065 together. Do not apply 0065 without this branch's code. The migration converts `dispute_cycles.status` from text to an enum and adds a unique index allowing one draft cycle per engagement. The old code does not check for an existing draft, so a second draft returns a 500 instead of a clean `409 DISPUTE_CYCLE_DRAFT_EXISTS`. Apply the migration and the code in the same release.
2. Run `scripts/enum-precheck.ts` against production first. It is read-only: it runs SELECTs only and prints values and counts, never rows. For this phase it checks that `dispute_cycles.status` holds only `draft`, `ready`, `sent` or `closed`, and that no engagement has more than one draft cycle. It also checks the earlier text-to-enum columns and reports on the legacy documents copy. It exits non-zero when anything is unknown. Resolve every unknown status value and every engagement with several drafts before continuing. The migration itself runs the same two checks and aborts with an error if they fail, before changing anything.
3. Back up production.
4. Apply migration 0065. Apply it on a production copy first if you can.
5. Spot-check one client's Reports tab and one round end to end after release: add an item to the round, open the wizard from the tray, generate letters, and confirm the cycle is `ready`.

Reversing the status conversion. There is no clean reversal. The migration is not wrapped in a down script, and rows written after release (corrections, manual items, dispositions, cycle links on disputes) have nowhere to go in the old schema. Restoring the backup is the only complete rollback. To undo only the status change on its own, the steps are:

1. Drop the index: `DROP INDEX "dispute_cycles_one_draft_per_engagement"`.
2. `ALTER TABLE "dispute_cycles" ALTER COLUMN "status" DROP DEFAULT`.
3. `ALTER TABLE "dispute_cycles" ALTER COLUMN "status" SET DATA TYPE text USING "status"::text`.
4. `ALTER TABLE "dispute_cycles" ALTER COLUMN "status" SET DEFAULT 'draft'` (the original column default, from migration 0024).
5. Drop the type: `DROP TYPE "dispute_cycle_status"`.

This undoes only the status column and index. It does not remove the new tables, columns or types, and the new code will not work against the old column.

## 3. Browser-verify checklist (NOT done)

Run `npm run dev` against a local database with a client that has a three-bureau report of at least 130 accounts (duplicate fixture rows if needed). Check at 375px and 1280px.

Layout and accessibility:
- 16px side gutter and no horizontal page scroll at 375px.
- The grid layout switch near 768px does not squeeze the bureau cells.
- Touch targets are 44px, including checkboxes. Focus rings are not clipped by the row container. Focus order is sensible.
- The payment history table scrolls.
- The sticky tray inside the tab's scroll area stays visible in the viewport, and does not cover a focused row or the last "Show 60 more" button.
- The tray wraps at phone width with the link full width.
- Dialogs fit at 375px, including the add-to-round dialog with three bureaus and documents. Focus moves into the dialog and back out when it closes. Enter submits once.

Grid:
- The grid pages by 60. Filters and search work across all rows. "Differs" and "corrected" labels show. The bureau picker re-renders the page.
- Expanding a row shows history, findings, disputes and corrections.

Corrections and items:
- Correct a creditor name. The corrected marker and the original show. Revert it.
- The correction dialog prefills real values in the right shape (dollars, date, flag). The account number is never prefilled, so staff type the full number.
- The network and page data payloads must not contain unmasked account numbers.
- Add a manual item and check its badge.
- Mark an item not disputing and confirm it cannot be added to the round. Set it back to disputable and confirm the round accepts it.

Round and wizard:
- Add items to the round. The tray counts are right. "Dispute this" is present.
- "Review and generate letters" opens the wizard on the configure step with items, bureaus and reasons selected, at both widths, with no selection flicker and a readable notice.
- Generate letters and check in the database that the cycle moves `draft` to `ready`. Mark the dispute sent and check it moves to `sent`.
- Reopen the old wizard link and confirm it shows "This round list was already used".

Import:
- Upload a report on the Reports tab and confirm it appears and parses as before.
- No console errors.

Database check: two concurrent adds to the round on a real database must leave one draft cycle holding both entries.

## 4. Known limits and deferred items

- A manual item can never be auto-flagged as a reinsertion. The reinsertion matcher needs a date opened or account digits, and manual items have neither. Changing the matching rule changes billing, so it needs an owner ruling. A verified Deletion Charge for a manual item is never flagged for reversal. Staff must watch for it.
- Dispute history, outcomes and deletion charges on a grid row attach through `negative_item_id`. After a fresh import, items are new rows, so a row starts with no history and the Disputed and Deleted summary counts reset for that report. A charge on a later report where the item is gone shows on no row. The Disputes tab still holds the full history. Matching by tradeline identity could be a follow-up.
- Corrections change what staff and letters see, so they also change the discrepancies in credit-analysis re-analysis and the "Reinsertion on" work item notes. These are workflow tasks only. They do not change billing.
- When a round has items on a bureau that are in the round and items on that bureau that are not, generation produces two letters for that bureau. Check this in QA.
- A cycle number above 3 leaves the dispute round unset in the wizard and shows a notice. Staff choose the round by hand. This is deliberate, so a clamp cannot silently trigger the round 3 policy.
- Deleting every letter of a round can leave its cycle in `ready` with no letters.
- If moving a cycle to `ready` fails, the failure is logged and swallowed. The letter is kept. Staff can then generate the same round twice. A warning flag could be added later.
- Only `PUT` and `DELETE` on `/api/workspace/disputes/[id]` move the cycle after a send change. Creating a dispute with a sent date or sending through the email service does not move the cycle to `sent`.
- A hand-built generate-letter request that combines `disputeItems`, a top-level `negativeItemId` and a cycle id skips the bureau re-check for that `negativeItemId`. The wizard never sends this. The not-disputing refusal still covers it.
- The not-disputing check in generate-letter is scoped to the client, but the item loaders that follow read by id alone.
- Pre-existing and not fixed in this phase: `POST /api/workspace/disputes` and `POST /api/workspace/disputes/generate-letter` load the requested `negativeItemId` or `negativeItemIds` without confirming they belong to the request's client. A staff user could attach another client's item to a dispute. This is security-relevant and needs triage.
- "Dispute this" does not warn that an ownership-claim reason is high risk. The server still blocks it at generation until the client confirmation exists. Remove from round removes the item for all bureaus. Adding an item that is already in the round keeps its old reason and evidence.
- The Reports tab now needs the `disputes:read` capability, where it needed `clients:read` before. Every role has both today.
- The grid compares a report against the next older completed report. The compare-reports route defaults to the two newest uploads and compares unmasked raw creditor names.
- A report added through a connector is stored with no engagement id, as the old upload route did.
- Verified only by mocks: the row locks and the one-draft unique index on a real Postgres, the status conversion on real data, and all layouts.

## 5. Owner decisions and earlier phases

Decisions for the owner:
- Policy for dispute cycle numbers above 3 (see section 4). Today staff pick the round by hand.
- Whether manual items should be matched for reinsertion, which changes the billing matching rule.
- Whether grid history should carry across fresh imports by tradeline identity.
- Whether to triage and fix the cross-client item gap in section 4.
- Whether to add a cycle warning flag for failed move-to-ready.

Earlier phases keep their own owner steps. See `docs/superpowers/plans/2026-12-04-phase-2-release-notes.md` for Phase 2. This phase builds on Phase 1 and Phase 3, whose migrations (0055-0063) and Phase 2's migration 0064 must be applied before 0065.
