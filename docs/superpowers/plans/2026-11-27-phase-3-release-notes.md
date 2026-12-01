# Phase 3 Client Workspace: Release Checklist (owner)

Migrations in this phase: 0058 to 0063. Agents generated them locally and never applied them to any database. Do the steps in order.

1. Run `npx tsx scripts/enum-precheck.ts` read-only against production before applying 0058. Review unknown lifecycle stages (an unknown value stops 0058 and needs mapping) and unmatched legacy documents.
2. Back up production.
3. Apply 0059 (unify client documents) and 0060 (drop `disputes.response_document_id` FK, add `evidence_type`) to a production copy first. On the copy, check the precheck count of users linked to multiple clients and decide how to handle them.
4. After the production deploy, re-run the 0059 copy step, or pause uploads between the copy and the deploy, so documents uploaded in between are not missed.
5. Release Tasks 6, 7 and 11 together. Task 11 holds the Accept/Reject UI; without it new clients cannot clear the ID and proof-of-address checks.
6. Apply the migrations in order: 0058 `engagement_lifecycle_enum` (14-value lifecycle enum on `service_engagements.lifecycle_stage`, guarded), 0059 (unifies client documents), 0060 (dispute evidence type, FK drop), 0061 `document_rejected_trigger` (adds the `document_rejected` email trigger), 0062 `client_requests` (client requests table, with `cancellation_reason`), 0063 (adds the `request_reminder` email trigger).
7. Create or review the `document_rejected` and `request_reminder` email templates in Settings -> Email templates. Production needs an active `document_rejected` automation rule and template, or no rejection email sends. `request_reminder` is sent directly from the template; if the template is missing, requests escalate to a staff task on day 2.
8. Schedule `/api/cron/client-reminders` (GET or POST, `Authorization: Bearer <cron secret>`) daily in the real scheduler. It is not in `vercel.json` or `.github`; DEPLOY.md lists it.
9. Staff document upload limit is 5 MB (the brief said 10 MB). Confirm that is acceptable.
10. The legacy portal view now shows staff-uploaded documents to clients. Confirm this is intended.
11. Uploads now accept `text/html` and trust the browser MIME type. Confirm downloads are served as attachments.
12. Run the duplicate-guard insert-twice test on local Postgres before production. It is only mock-tested so far.
13. The 375px and 1280px browser check is still outstanding (needs a seeded local database): every tab loads by URL, sticky sidebar on desktop and collapsed on phone, stepper and tab bar scroll inside themselves, no horizontal page scroll, Dialogs trap focus and close on Escape, Documents review, requests, manual scores and the feed work end to end, no console errors. Also back-date a request locally and trigger the cron to confirm a reminder email is logged.
