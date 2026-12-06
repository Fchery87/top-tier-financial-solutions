# 15: Fix bulk submission tracking, Mark-as-Sent UI, evidence packet linking, and outcome idempotency

Spec: [04-dispute-engine-croa-fcra.md](../../specs/04-dispute-engine-croa-fcra.md#4-as-an-operator-i-want-reliable-submission-tracking-evidence-packet-linking-and-mark-as-sent-controls-everywhere-disputes-are-managed)
Blocked by: 13
Size: medium

## Goal

Fix every operational gap in marking disputes sent, attaching evidence packets, logging bureau responses, and rewriting letters so staff can manage full dispute rounds reliably without silent drops or duplicate records.

## Done when

- [ ] `useBulkDisputeSubmission.ts` captures per-bureau `submissionMethod`, actual bureau name as `submissionRecipient`, `sentAt` (normalizing `submissionDate` into `sentAt`), and individual `trackingNumber` per bureau (never hardcoding `'online'`, `'bureau'`, or copying one tracking number across TU/EX/EQ).
- [ ] `/workspace/disputes` and `DisputeDetailPanel.tsx` provide a "Mark as Sent" modal for `draft`/`ready` disputes (calling the CROA-gated submission path, setting `sentAt` + tracking, and advancing `dispute_cycles` to `sent`).
- [ ] `EvidencePacketPanel.tsx` sends `item_kind` and `item_id` when creating packets so `decideHighRiskClaims` and `loadNewFacts` detect them immediately.
- [ ] `PUT /api/workspace/disputes/[id]` updates `dispute_outcomes` idempotently (no duplicate rows on repeated PUTs), blocks `reasonCodes` edits after `sentAt` (HTTP 409), and `DELETE /api/workspace/disputes/[id]` blocks hard-deleting already-sent/resolved disputes (HTTP 409).
- [ ] `src/app/api/workspace/disputes/discrepancies/route.ts` stops treating `account_missing` (present on some bureaus, absent on others) as a cross-bureau mismatch (`CONTEXT.md:214`) and validates client ownership on `POST` resolve.
- [ ] `POST /api/workspace/disputes/[id]/letter/rewrite` returns HTTP 503 with a clear message when no LLM API key is configured instead of saving an unchanged duplicate revision.
- [ ] Tests cover per-bureau bulk tracking, Mark-as-Sent modal + cycle transition, `EvidencePacketPanel` item linking, idempotent outcome logging, post-send immutability, and 503 rewrite without API key, and the full check suite passes.

## Notes

- Also check `StepConfigure.tsx`: ensure `Template-Based` mode actually uses deterministic template rendering instead of invoking LLM generation.
