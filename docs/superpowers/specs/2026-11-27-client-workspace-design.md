# Client Workspace Design (Phase 3)

Date: 2026-11-27
Status: Approved in brainstorming
Roadmap: `2026-11-27-client-management-roadmap.md`

## Problem

The client page (`src/app/workspace/clients/[id]/page.tsx`) is one client-rendered page.
One hook (`useClientRecord`) loads every tab's data when the page opens. There is no client
sidebar, no stage stepper, no Documents or Messages tab, and no communications feed. The
required-documents checklist (the Compliance Gate) shows only inside the Billing tab.
Nothing reminds clients about unsigned agreements, missing documents or re-imports. Manual
score entry is impossible, although `credit_score_history.source` allows `manual_entry`.

Documents live in two tables: `client_documents` (legacy, tied to `client_cases`, written
by portal uploads) and `client_identity_documents` (written by staff). The client's stage
also lives in two places: `clients.stage` (enum) and `service_engagements.lifecycle_stage`
(free text).

## Decisions made with the owner

| Question | Decision |
|---|---|
| Page structure | One route per tab under a shared layout (approach A) |
| Stages | Six visible steps (lead, consultation, agreement, onboarding, active, completed) grouping the 14 canonical lifecycle stages in `CONTEXT.md`. Dispute rounds show inside Active |
| Reminders | Email on days 2, 5 and 10 after a request, then stop and create a staff task |
| Re-imports | Either: remind the client first; if nothing arrives, create a staff task to pull the report |
| Texting | Not in this phase |

## Scope

In scope: route-per-tab layout, sticky sidebar, stage stepper, Overview checklists,
Documents tab with review, client requests and reminders, re-import requests, Scores tab
with manual entry and dispute markers, Messages tab, communications feed, a shared
accessible dialog.

Out of scope: SMS, report and dispute views (Phase 4), payments (Phase 2).

## Routes and layout

```
src/app/workspace/clients/[id]/
  layout.tsx            server: loads ClientSummary, renders sidebar + stepper + tab nav
  page.tsx              redirects to ./overview
  overview/page.tsx
  documents/page.tsx
  reports/page.tsx      existing ReportsTab content (Phase 4 replaces it)
  disputes/page.tsx
  scores/page.tsx
  messages/page.tsx
  tasks/page.tsx
  notes/page.tsx
  billing/page.tsx
  audit-report/page.tsx (unchanged)
```

- `layout.tsx` is a server component. It authorizes with `requireCapability('clients:read')`
  and calls `notFound()` for a missing client.
- Each tab page is a server component that loads its own data through a loader in
  `src/lib/client-workspace/`, then renders the existing client component for interaction.
  Mutations keep using the existing API routes; after a mutation the client component
  calls `router.refresh()`.
- Each tab has `loading.tsx` and `error.tsx` using one shared skeleton and error card.
- `?tab=` links from before the change redirect to the new route.

### `ClientSummary` (sidebar and stepper data)

```ts
interface ClientSummary {
  id: string; name: string; email: string; phone: string | null;
  assignedTo: { id: string; name: string } | null;
  engagement: { id: string; serviceType: 'credit_audit' | 'credit_restoration'; stage: ClientStage; round: number | null } | null;
  scores: { transunion: number | null; experian: number | null; equifax: number | null; changeSinceFirst: { transunion: number | null; experian: number | null; equifax: number | null } };
  balanceDueCents: number;
  nextAction: { label: string; href: string } | null;
  openRequestCount: number;
}
```

Names and contact fields are decrypted with the existing helpers (`decryptClientName`,
`decryptClientData`), never sent encrypted.

`nextAction` is computed by a pure function `deriveNextAction(facts)` in priority order:
unsigned agreement, open document requests, rejected documents, report re-import due,
items needing review (Phase 1 deletion charges), draft round invoice, none.

### Sidebar

Shows name, contact, assigned staff, stage, the three scores with change since the first
report, balance due, the next action, and open requests. It sticks on desktop (`lg:` and
up). Below `lg` it becomes a collapsible summary card above the tabs.

### Stage stepper

`CONTEXT.md` defines the canonical 14-stage Client Lifecycle, and the code already writes
its values (for example `ready_for_first_work` in
`src/app/api/workspace/service-engagements/route.ts:143`). The owner chose six visible
steps. Both hold: the stepper shows six groups, and each canonical stage belongs to one
group. The current detailed stage shows as a caption under the current step (for example
"Agreement · Cancellation window").

| Stepper group (`client_stage`) | Canonical lifecycle stages |
|---|---|
| Lead | `lead` |
| Consultation | `consultation_scheduled`, `qualified` |
| Agreement | `agreement_sent`, `agreement_signed`, `cancellation_window` |
| Onboarding | `onboarding_documents_required`, `ready_for_first_work` |
| Active (shows `Round N`) | `active_dispute_cycle`, `awaiting_response`, `results_review`, `next_round_or_completed` |
| Completed | `maintenance_monitoring`, `closed` |

`service_engagements.lifecycle_stage` becomes a new `engagement_lifecycle_stage` enum with
those 14 values (precheck and guarded migration, same pattern as Phase 1 Task 1; an
unknown existing value stops the migration for the owner to map). It is the source of
truth. A single function `setEngagementStage(engagementId, stage)` writes it and sets
`clients.stage` to its group, so existing list views and filters keep working.
`stageGroupFor(stage)` is a pure function with a test covering every value. `Round N`
comes from the highest dispute round sent for the engagement.

## Overview tab

- Progress checklist: the Compliance Gate checks (moved from Billing; Billing links to
  them), then the internal steps for the current stage from a static per-stage list in
  `src/lib/client-workspace/stage-steps.ts`. Each internal step is derived from data (for
  example "First dispute package submitted" from services-rendered events). None is a free
  checkbox, so the checklist cannot drift from reality.
- Required documents checklist: identity document, proof of address, signed agreement,
  each with status (missing, requested, pending review, rejected, accepted) and a "Request"
  or "Review" action.
- Latest communications: the five newest feed entries and a link to Messages.
- Recommendations (existing).

## Documents and requests

### One documents table

`client_identity_documents` becomes the only document table. New columns:

- `uploaded_by_kind`: `client` | `staff`
- `review_status`: `pending_review` | `accepted` | `rejected` (staff uploads default to
  `accepted`, client uploads to `pending_review`)
- `reviewed_by_id`, `reviewed_at`, `rejection_reason`
- `client_request_id` (the request it fulfils, if any)

`identity_doc_type` gains `agreement_copy`, `bureau_letter` and `correspondence`.

Migration: copy every `client_documents` row into `client_identity_documents`, mapping
`file_type` (`id_document` → `government_id`, `credit_report` → `credit_report`,
`dispute_letter` → `correspondence`, `correspondence` → `correspondence`, otherwise `other`),
`uploaded_by_kind = 'client'` and `review_status = 'accepted'` (they already count today).
The client is resolved through `client_cases.user_id` → `clients.user_id`. Rows that cannot
be resolved are listed by the migration precheck and left in place. `client_documents` is
read-only after this phase and dropped in a later clean-up.

The portal upload route writes to `client_identity_documents`. `buildDocumentChecklist`
reads only `accepted` rows from it.

### Review

Staff accept or reject a client upload. Rejecting needs a reason. It emails the client,
with the reason, asking for a new upload, and reopens the matching request.

### `client_requests`

| Column | Notes |
|---|---|
| `id`, `client_id`, `service_engagement_id` | |
| `kind` | `sign_agreement` \| `upload_document` \| `upload_credit_report` |
| `document_type` | for `upload_document` |
| `dispute_round` | for `upload_credit_report` |
| `status` | `open` \| `fulfilled` \| `cancelled` \| `escalated` |
| `requested_at`, `requested_by_id` (null when automatic) | |
| `reminders_sent` (int), `last_reminder_at` | |
| `escalated_at`, `escalation_task_id` | |
| `fulfilled_at`, `fulfilled_by_kind` | |

Partial unique index: one `open` request per (`client_id`, `kind`, `document_type`,
`dispute_round`).

Requests are opened:
- `sign_agreement` when an agreement is sent.
- `upload_document` by staff, or automatically when the engagement reaches `onboarding_documents_required`
  for each missing required document.
- `upload_credit_report` by the re-import rule below.

Requests are fulfilled automatically: agreement signed; a document of that type accepted;
a credit report for the engagement imported after the request opened. Staff can cancel a
request.

### Reminders

`POST /api/cron/client-reminders`, guarded by `CRON_SECRET` like the existing cron routes,
scheduled daily. It is added to the cron list in `docs/DEPLOY.md`.

The pure function `decideReminder({ request, now, preferences })` returns
`send_reminder(n)`, `escalate` or `none`:

- Day thresholds are 2, 5 and 10 calendar days after `requested_at`. Reminder `n` is sent
  when `now` has passed threshold `n` and `reminders_sent < n`. At most one reminder per
  run, so a missed day never sends two at once.
- After the third reminder, once 3 more days pass without fulfilment: `escalate`, which
  creates a staff task (assigned to the client's assigned staff, due today) and sets
  `escalated`.
- Clients with `email_enabled = false` get no reminders. Their requests escalate on day 2.
- `upload_credit_report` reminders go to the client. Its escalation task says "Pull this
  client's credit report".

Each reminder uses `triggerAutomation` with new trigger types `request_reminder` and
`document_rejected`. They are logged in `email_send_log` with the request id in
`metadata`.

### Re-import rule

When the first letter of round N for an engagement is marked sent, an
`upload_credit_report` request is scheduled for that round: it opens 35 days later, or as
soon as every dispute in the round has a recorded response, whichever is first. The daily
cron opens scheduled requests by computing them, so no extra table is needed: for each
active engagement, find the latest sent round without an open or fulfilled report request
and apply the rule.

## Scores tab

- History table with date, three scores, average, source (Import or Manual) and note.
  Manual rows can be deleted by staff with `clients:write`.
- Manual entry form: date (not in the future), at least one bureau score from 300 to 850,
  source label (for example "Client's monitoring app"), and an optional note. Saved with
  `source = 'manual_entry'`.
- Chart: the existing trend chart, with markers for round sent dates and deletions
  (`dispute_outcomes.outcome = 'deleted'`, by response date).
- Route: `POST/DELETE /api/workspace/clients/[id]/scores`.

## Messages tab and communications feed

- Messages tab: threads for this client using the existing `/api/workspace/messages?client_id=`
  and its compose flow.
- Feed: `loadCommunicationsFeed(clientId, { limit, before })` merges, newest first:
  messages, `email_send_log` rows, request opened/reminded/escalated/fulfilled events,
  agreement sent/signed, document uploaded/reviewed, and client notes. Each entry has
  `{ at, kind, title, detail, href }`. It pages with a `before` cursor. No new table.

## Shared dialog

`src/components/ui/Dialog.tsx`: focus trap, Escape to close, focus returns to the trigger,
`role="dialog"` with `aria-modal` and a labelled title, scroll lock. The client page's
upload and audit-report modals and the Phase 1 billing dialogs use it.

## Error handling

- The cron route processes each request in its own try/catch, logs failures with
  `logServerEvent`, and returns counts `{ reminded, escalated, failed }`. It returns 500
  only when it cannot load requests at all.
- A failed reminder email does not increment `reminders_sent`, so the next run retries.
- Loaders return typed `not_found`. Tab pages call `notFound()`.

## Testing

- Pure tests: `decideReminder` (each threshold, one per run, escalation, email disabled),
  the re-import rule (35 days versus all responses in), `deriveNextAction` priority,
  stage-step derivation, document type mapping for the migration, feed merge order and
  paging.
- Route tests: capabilities for every new route, cron secret refusal, score validation.
- Component tests: sidebar, stepper, checklists, Dialog focus and Escape.
- Browser check at 375px and desktop: no horizontal scroll, sticky sidebar, no console
  errors.

## Glossary additions (`CONTEXT.md`)

Client Request, Reminder, Escalation, Communications Feed.
