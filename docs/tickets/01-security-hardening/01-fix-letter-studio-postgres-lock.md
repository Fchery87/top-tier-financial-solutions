# 01: Fix Letter Studio PostgreSQL row lock query

Spec: [01-security-and-postgres-hardening.md](../../specs/01-security-and-postgres-hardening.md#1-as-a-staff-member-using-letter-studio-i-want-manual-saves-ai-rewrites-and-revision-reverts-to-succeed-on-real-postgresql-without-sql-errors)
Blocked by: none
Size: small
Status: done (pending PR)
Branch: `fix/letter-studio-and-data-protection`

## Goal

Fix the raw SQL lock query in `saveDisputeLetter` so Letter Studio manual saves, AI rewrites, and revision reverts execute cleanly against real PostgreSQL without `42702` (ambiguous column) or `0A000` (`FOR UPDATE` on outer join) failures.

## Done when

- [x] `lockDispute` in `src/lib/dispute-letter-workflow.ts` qualifies every selected column (`disputes.id`, `disputes.status`, `disputes.sent_at`, `disputes.letter_content`, `disputes.reason_codes`, `disputes.creditor_name`, `disputes.account_number`, `disputes.bureau`, `disputes.letter_context_snapshot`, `negative_items.original_creditor`) and locks with `FOR UPDATE OF disputes`.
- [x] Manual save (`PUT /api/workspace/disputes/[id]/letter`), AI rewrite (`POST .../rewrite`), and revision revert (`POST .../revert`) succeed on real PostgreSQL both when `negative_item_id` is populated and when it is `NULL`.
- [x] Unhappy path handled: saving, rewriting, or reverting an already-sent dispute returns HTTP 409 and leaves `letter_content` unchanged.
- [x] Tests cover the rendered SQL (`FOR UPDATE OF disputes` and qualified column names), both null and non-null `negative_item_id` rows, and the 409 sent-dispute guard, and the full check suite passes.

## Notes

- Primary file: `src/lib/dispute-letter-workflow.ts:119-139`.
- Verify against a real local/throwaway Postgres instance during `verify-live` (mocked DB tests hid both Postgres errors previously).
