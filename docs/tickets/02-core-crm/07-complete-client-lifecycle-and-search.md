# 07: Complete client lifecycle, engagement stage UI, encrypted search, and safe archiving

Spec: [02-core-crm-and-bloat-removal.md](../../specs/02-core-crm-and-bloat-removal.md#2-as-an-operator-i-want-to-convert-leads-create-and-edit-clients-manage-engagements-and-stages-search-by-name-or-phone-and-archive-clients-safely-without-losing-croa-or-billing-records)
Blocked by: 06
Size: medium
Status: done
Branch: feat/ticket-07-client-lifecycle-and-search

## Goal

Make lead conversion, client creation/editing, `service_engagements` creation and stage transitions, encrypted client search, staff assignment, and CROA-safe client archiving work end to end in the staff workspace.

## Done when

- [x] Migration adds `'converted'` to `consultationstatus` enum, adds `clients.archived_at`, drops `clients.stage`, and updates `onDelete: 'restrict'` on `client_agreements`, `disclosure_acknowledgments`, `invoices`, `services_rendered_events`, and `client_fee_terms` (verified via strict replay).
  - `drizzle/0068_client_lifecycle_archive.sql`. Throwaway local Postgres 19 (port 55432): `scripts/replay-migrations.mjs` replayed 69 migrations on an empty DB cleanly; enum = `{new,contacted,qualified,archived,converted}`, `clients.stage` and type `client_stage` gone, all five FKs `confdeltype = r`. Seeded upgrade test (DB at 0067 with a client, signed agreement, acknowledged disclosure, invoice, services-rendered event, fee terms, engagement): each of the 11 statements applied in its own psql session; all rows kept; `DELETE FROM clients` failed on the agreement, invoice, services-rendered and fee-terms RESTRICT FKs (one client each), deleting the signed agreement failed on the disclosure RESTRICT FK, a client with no records still deletes, `'converted'` usable. `npx drizzle-kit generate` then reports "No schema changes".
- [x] `/workspace/leads` has a "Convert to Client" action calling `POST /api/workspace/leads/[id]/convert` that transactionally creates `clients` + initial `service_engagements` (`credit_restoration` or `credit_audit`), sets the lead to `'converted'`, and navigates to `/workspace/clients/[id]`.
  - `ConvertLeadAction` (leads detail dialog and the Clients page "Convert Lead" dialog); `convertLead()` in `client-store.ts` locks the lead (`FOR UPDATE`). Tests: `src/__tests__/api/workspace/client-lifecycle.test.ts`, `src/lib/client-workspace/__tests__/client-store.test.ts`, `src/components/workspace/leads/__tests__/ConvertLeadAction.test.tsx`.
- [x] `POST /api/workspace/clients` optionally creates an initial `service_engagement` atomically; `CreateClientModal.tsx` coerces empty `date_of_birth` to `null` and surfaces API error toasts; `OverviewTab.tsx` sends only editable fields (including street/city/state/zip, DOB, SSN last-4, `assigned_to`) to `PUT /api/workspace/clients/[id]` and shows error toasts on failure.
  - Server also coerces blank optional strings to null (`client-fields.ts`); `assigned_to` must be an active team member (400 otherwise); PUT returns 404 for a missing client. Tests: `client-lifecycle.test.ts`, `CreateClientModal.test.tsx`, `OverviewTab.test.tsx`.
- [x] `StageStepper.tsx` supports interactive lifecycle stage transitions via `PATCH /api/workspace/service-engagements` (enforcing Compliance Gate when entering `ready_for_first_work` or later), `/api/workspace/dashboard/pipeline` and `src/lib/client-workspace/loaders.ts` use `service_engagements.lifecycle_stage`, and staff can open a new engagement (e.g., Credit Restoration after a completed Credit Audit).
  - `StageControls.tsx` (shown with `agreements:write`, hidden for archived clients) lists 409 blockers inline. Pipeline drag moves the primary engagement to the group's entry stage through `checkStageGate` (`pipeline-store.ts`). `setEngagementStage` no longer writes `clients.stage`. Tests: `StageStepper.test.tsx`, `pipeline-store.test.ts`, `set-engagement-stage.test.ts`, `service-engagements.test.ts`, `loaders.test.ts`.
- [x] `/workspace/clients` and `/workspace/messages` search matches case-insensitive substrings across decrypted `firstName`, `lastName`, `email`, and normalized phone digits, and sorts by decrypted display name.
  - Both pages call `GET /api/workspace/clients?search=`; matching runs in `client-store.ts` / `client-search.ts` on the server. Tests: `client-search.test.ts`, `client-store.test.ts`.
- [x] Archiving a client sets `clients.archived_at` instead of hard-deleting rows (hidden from default lists with an "Include archived" toggle), guaranteeing signed CROA contracts and invoices are never deleted.
  - `DELETE` and `PATCH {archived}` on `/api/workspace/clients/[id]` archive/restore with an audit row in the same transaction; Clients page has Archive/Restore and "Include archived". Signed or cancelled client agreements can no longer be deleted (409); unsigned ones are deleted after their disclosures. Tests: `client-lifecycle.test.ts`, `client-store.test.ts`, `delete-and-read-audit.test.ts`, `ClientFilters.test.tsx`; FK refusal proven on local Postgres (above).
- [x] Unhappy paths handled: converting an already-converted lead returns 409; advancing to `ready_for_first_work` with unmet Compliance Gate checks returns 409 listing blockers.
  - Convert: 409 with `client_id` when the lead is `converted` or already has a client. Stage: existing `service-engagements` tests plus the pipeline PATCH (`blocking_checks`).
- [x] Tests cover lead conversion, client create/edit with blank DOB, stage transitions, encrypted search, and soft-archive, and the full check suite passes.
  - Tests added for every item. Local gates on the final commit: `npm run typecheck` clean, `npm run lint` clean, targeted `npx vitest run src/__tests__ src/lib src/components/workspace` = 394 files / 3541 tests passed. Full suite and `next build` left for CI (not run locally: RAM).

## Notes

- **Migration design.** One file, every statement self-contained: `ADD VALUE` first and nothing in the file uses `'converted'` (a new enum value cannot be used in the transaction that adds it); each FK is swapped with one `ALTER TABLE ... DROP CONSTRAINT ..., ADD CONSTRAINT ...` so there is no window without the constraint. Generated in two `drizzle-kit` passes (add-and-drop on one table triggers an interactive rename prompt) and merged into 0068 with its snapshot; `drizzle-kit generate` reports no drift. `client_fee_terms.service_engagement_id` stays `cascade` (engagements are never deleted, and the client FK now blocks the client delete).
- **`clients.stage` data.** Not carried into `service_engagements`. For clients with an engagement it was a six-group mirror written by `setEngagementStage`, so nothing is lost. For clients without one, copying it would guess a service type and could place a client past the Compliance Gate with no attested checks. Those clients show in the pipeline's Lead column until staff open an engagement.
- **Search scaling.** Names and phone use random-IV encryption, so SQL cannot match or order them. A search (or `sort_by=name`) decrypts at most `SEARCH_SCAN_LIMIT` = 2,000 of the newest rows that pass the SQL filters (status, archived), filters and sorts in memory, then pages; `search_truncated: true` tells the UI when the cap was hit. Nothing is logged and no ciphertext leaves the server. Past a few thousand clients the next step is a keyed blind index (HMAC of normalized name and phone tokens) for exact and prefix matches.
- **Pipeline PATCH capability** is now `agreements:write`, the same as every other stage writer (was `clients:write`). The pipeline response keeps its existing camelCase shape.
- **Folded in from ticket 06's follow-ups.** `RoundInvoicesPanel` keeps the Void dialog (and the typed reason) open on a refusal and shows the error inside it; `CreateClientModal` locks the client fields once the client exists and relabels the button "Retry uploads".
- **OverviewTab.** Removed the legacy "Onboarding & Readiness" and "Activity Timeline" cards (covered by `ChecklistCards` and the communications feed); the at-risk reminder stays as a compact banner.
- **UI source:** inherit existing workspace patterns (Card, Button, StatusBadge, ConfirmDialog, native selects with the input tokens). No new screens.
- **ui-check / verify-live:** screenshots and the browser click-through were not run because a dev server cannot run on this machine; behavior is covered by component and route tests and the local Postgres migration checks.
- **Follow-ups (not in this ticket).** Global workspace search (`/api/workspace/search`) and dashboard counts still include archived clients. `AGENTS.md` still says migrations are "currently up to 0065".

- **Migration rollout (lesson).** `drizzle-kit migrate` applies all pending migrations in one transaction, so a migration must not USE an enum value added by `ALTER TYPE ... ADD VALUE` in an earlier migration of the same unapplied batch (Postgres "unsafe use of new enum value"). 0068 only adds `'converted'`; any later migration that uses it must go out in a separate `db:migrate` run. Recorded in AGENTS.md Lessons.
- **Archived-client policy (owner to confirm).** An archived client is treated as closed, with no extra state: restoring (clearing `archived_at`) reverses all of it.
  - Cron: excluded from `nudge-stalled-clients`, `client-reminders` (open requests and re-import candidates) and `dispute-escalations`.
  - Portal: `getPortalSessionUser()` (the one shared guard every `/api/portal/*` route already uses) returns null for an archived client, so every portal route answers its existing 401 and reads nothing; the portal layout shows "Your account is closed. Contact the firm for help." The routes return 401, not a distinct 403 `ACCOUNT_CLOSED`, because that keeps the check in one place; say so if a distinct code is wanted.
  - New billing and letter work is refused with 409 `CLIENT_ARCHIVED` through one helper (`src/lib/client-workspace/client-active.ts`): invoice create, round-invoice draft and issue, payments collect (and its preview), dispute create, generate-letter and drafts/generate, dispute-cycle create, quick-redispute, letter rewrite, engagement create and stage change, pipeline move, dispute mark-sent (status `sent`/`submitted` or `sentAt`), manual letter save (Letter Studio PUT and `letterContent` in the dispute PUT), and every automation email through `triggerAutomation` (nudge, client-visible task emails, document rejected, dispute sent). Recording a response outcome stays allowed. Reads, voids, payments recording and history stay available to staff.
  - Not covered (known gaps, low, follow-up if wanted): invoice void, manual payment recording and refunds on an archived client's existing invoices; deletion-charges detect, backfill and letter proof; next-round; evidence-packets; agreements POST; client requests and messages POST; fee-terms; global search and dashboard counts.
  - Portal closed check with several client rows for one user: closed only when every linked client is archived (portal routes pick a row with an unordered `limit(1)`, so this is the only deterministic rule).
- **Concurrent convert.** The lock (`FOR UPDATE` on the lead) is asserted in `client-store.test.ts` and the post-lock replay (second caller sees the first caller's client and gets `already_converted`, writing nothing) is covered with mocks. True interleaving needs real Postgres and was not exercised.

## Review follow-ups (second pass)

| # | Finding | Change | Evidence |
|---|---|---|---|
| 1 | Archived clients still got cron email, portal access, billing and letters (medium) | `isNull(clients.archivedAt)` in the three crons; `isPortalAccountClosed` behind `getPortalSessionUser`; `assertClientActive`-style helper `isClientArchived` / `clientArchivedResponse` on billing and letter paths | `reminder-store.test.ts`, `nudge-stalled-clients.test.ts`, `dispute-escalation-runner.test.ts`, `portal/archived-client.test.ts`, `PortalAccountClosed.test.tsx`, `workspace/archived-client-guard.test.ts` (invoice create, collect, round draft and issue, dispute create, generate-letter, dispute-cycles, quick-redispute) |
| 2 | `loadClientCoreFor` decrypted DOB and SSN last 4 for every page (medium) | Core loader no longer selects or returns them; `loadClientEditableIdentity` (clients:write only, own sensitive read) feeds the Overview edit form; read-only viewers get no DOB/SSN fields and the PUT omits them | `loaders.test.ts`, `OverviewTab.test.tsx`, `client-tab-pages.test.tsx` |
| 3 | PUT accepted `user_id` and `lead_id` (low-medium) | Removed from the schema and from `updateClient`; the strict schema returns 400 | `client-lifecycle.test.ts` (PUT with `user_id` or `lead_id` is 400 and `updateClient` is not called) |
| 4 | Gate and stage write not atomic (low) | `setEngagementStage({ expectedFrom })` makes the UPDATE conditional on the stage the gate ran against; no row returns `stage_changed` and the routes answer 409 `STAGE_CHANGED` | `set-engagement-stage.test.ts`, `service-engagements.test.ts`, `pipeline-store.test.ts`, `client-lifecycle.test.ts` |
| 5 | Unsigned agreement delete could remove acknowledged disclosures; missing agreement returned 200 (low) | 409 when any disclosure is acknowledged; 404 for a missing agreement | `delete-and-read-audit.test.ts` |
| 6 | Pipeline move and engagement PATCH ignored archived clients (low) | Both answer 409 `CLIENT_ARCHIVED` (POST now carries the code too) | `pipeline-store.test.ts`, `service-engagements.test.ts`, `client-lifecycle.test.ts` |
| 7 | Search truncation copy, messages page, sort order (low) | Clients banner points to the status filter and the Include archived toggle; the new-thread client search shows the truncation notice; `sort_order=desc` reverses a name sort with a search (name sorts default to A to Z) | `ClientsPage.null-names.test.tsx`, `MessagesPage.test.tsx`, `client-store.test.ts`, `client-lifecycle.test.ts` |
| 8 | Lesson on enum migrations | Notes above and AGENTS.md Lessons | n/a |
| 9 | Engagement POST and pipeline move for an archived client | Covered by 6 | `service-engagements.test.ts`, `pipeline-store.test.ts` |

## Review follow-ups (re-review)

| # | Finding | Change | Evidence |
|---|---|---|---|
| 1 | Automation emails still reached archived clients (medium) | `triggerAutomation` returns 0 for an archived client before reading rules | `email-request-reminder.test.ts` |
| 2 | Dispute mark-sent and manual letter save ignored archived clients (low-medium) | 409 `CLIENT_ARCHIVED` in the dispute PUT (mark-sent, `letterContent`) and the letter PUT; response outcomes still allowed | `workspace/archived-client-guard.test.ts`, `letter-sent-dispute-409.test.ts` |
| 3 | Agreement delete could race a new acknowledgment (low) | Disclosure delete is limited to `acknowledged = false`; the RESTRICT foreign key error (23503) maps to 409 | `delete-and-read-audit.test.ts` |
| 4 | `isPortalAccountClosed` read one arbitrary row (low) | Closed only when every linked client is archived | `portal/archived-client.test.ts` |
| 5 | Missing guard tests (low) | Letter rewrite and collect preview refuse archived clients | `workspace/archived-client-guard.test.ts` |
| 6 | Policy notes | This section and the policy list above | n/a |

Local gates after the second pass: `npm run typecheck` clean, `npm run lint` clean, targeted `npx vitest run` (api, lib, components, app tests) passing; results in the report. Full suite and `next build` still left for CI.

- Full check suite: PR #60 CI run 49403570240 on c0947a1 passed lint, typecheck, the full Vitest suite (402 files) and `next build`; "Migrations replay on an empty database" passed. CodeRabbit skipped the PR (101 files, over its 100-file limit), so review relied on the Opus review-change + security-pass and two focused re-reviews (all findings fixed or recorded as known gaps).
