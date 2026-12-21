# 15: Fix bulk submission tracking, Mark-as-Sent UI, evidence packet linking, and outcome idempotency

Spec: [04-dispute-engine-croa-fcra.md](../../specs/04-dispute-engine-croa-fcra.md#4-as-an-operator-i-want-reliable-submission-tracking-evidence-packet-linking-and-mark-as-sent-controls-everywhere-disputes-are-managed)
Blocked by: 13
Size: medium

## Goal

Fix every operational gap in marking disputes sent, attaching evidence packets, logging bureau responses, and rewriting letters so staff can manage full dispute rounds reliably without silent drops or duplicate records.

## Done when

- [x] `useBulkDisputeSubmission.ts` captures per-bureau `submissionMethod`, actual bureau name as `submissionRecipient`, `sentAt` (normalizing `submissionDate` into `sentAt`), and individual `trackingNumber` per bureau (never hardcoding `'online'`, `'bureau'`, or copying one tracking number across TU/EX/EQ).
  - Evidence: `useBulkDisputeSubmission.ts:54`; method and tracking number are kept per letter, so two creditors under one bureau stay apart, and staff must choose each method. Tests: "sends each bureau its own method, tracking number and recipient", "keeps two creditor letters under one bureau apart", "sends nothing until every letter has a chosen method" (`useBulkDisputeSubmission.test.ts`).
- [x] `/workspace/disputes` and `DisputeDetailPanel.tsx` provide a "Mark as Sent" modal for `draft`/`ready` disputes (calling the CROA-gated submission path, setting `sentAt` + tracking, and advancing `dispute_cycles` to `sent`).
  - Evidence: `MarkAsSentDialog.tsx:25`, used at `disputes/page.tsx:325` and `DisputeDetailPanel.tsx:378`; `MarkAsSentDialog.test.tsx` (recipient per type, 409 blockers); cycle move: `dispute-cycle-letters.test.ts` "asks the cycle to move to sent after the dispute is marked sent". Not checked in a running browser.
- [x] `EvidencePacketPanel.tsx` sends `item_kind` and `item_id` when creating packets so `decideHighRiskClaims` and `loadNewFacts` detect them immediately.
  - Evidence: `EvidencePacketPanel.tsx:156`; test "sends the %s item_kind and item_id with the packet".
- [x] `PUT /api/workspace/disputes/[id]` updates `dispute_outcomes` idempotently (no duplicate rows on repeated PUTs), blocks `reasonCodes` edits after `sentAt` (HTTP 409), and `DELETE /api/workspace/disputes/[id]` blocks hard-deleting already-sent/resolved disputes (HTTP 409).
  - Evidence: `disputes/[id]/route.ts:490` (row lock), `:240` (409), `:695` (409); `dispute-outcome-and-creditor-name.test.ts`. Two concurrent PUTs on the throwaway e2e Neon branch wrote 2 rows before the fix and 1 after; a changed outcome still added a row.
- [x] `src/app/api/workspace/disputes/discrepancies/route.ts` stops treating `account_missing` (present on some bureaus, absent on others) as a cross-bureau mismatch (`CONTEXT.md:214`) and validates client ownership on `POST` resolve.
  - Evidence: `discrepancies/route.ts:65` and `:179`; `discrepancies.test.ts` (account_missing not recommended; another client's row is 404).
- [x] `POST /api/workspace/disputes/[id]/letter/rewrite` returns HTTP 503 with a clear message when no LLM API key is configured instead of saving an unchanged duplicate revision.
  - Evidence: `letter/rewrite/route.ts:141`; `letter-rewrite.test.ts` "returns 503 without saving when no LLM API key is configured".
- [ ] Tests cover per-bureau bulk tracking, Mark-as-Sent modal + cycle transition, `EvidencePacketPanel` item linking, idempotent outcome logging, post-send immutability, and 503 rewrite without API key, and the full check suite passes.
  - Open: the listed behaviours have tests, and lint, typecheck and the API, lib and component tests pass, but the full check suite (`npm run validate`) was not run.

## Notes

- Also check `StepConfigure.tsx`: ensure `Template-Based` mode actually uses deterministic template rendering instead of invoking LLM generation.
  - Checked, not fixed (to be filed as its own issue): the choice between AI and Template-Based is not sent to `generate-letter`, which calls the AI letter generator in both modes (deterministic text only when the provider is unavailable or fails). The route also never reads the `perItemInstructions` that Template-Based mode sends.
