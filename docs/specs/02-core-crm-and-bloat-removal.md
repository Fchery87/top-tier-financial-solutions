# Spec: Core CRM Loop Completion and Bloat Removal

Status: agreed
Related: [CONTEXT.md](../../CONTEXT.md), [ADR 0006](../adr/0006-bill-deletions-per-bureau.md), [ADR 0007](../adr/0007-collect-invoices-from-bank-accounts.md), [ADR 0010](../adr/0010-invite-only-portal-single-billing-and-cms-retirement.md)

## Problem

Roughly 30% of the repository consists of an unused public marketing CMS (`pages`, blog, FAQs, testimonials, disclaimers, services, newsletter stack) and superseded legacy tables (`client_cases`, `fee_configurations`, `dispute_batches`, `bookings`, `sla_*`). Meanwhile, core daily CRM flows cannot be completed in the UI: creating a client does not create a `service_engagement`, no UI exists to send a CROA agreement or invite a client or staff member after closing `/sign-up`, every new client hits a "No Active Cases" dead-end in `/portal`, portal clients cannot message staff or upload Proof of Address/SSN cards, creating/editing clients silently fails with HTTP 400, encrypted client name search is broken, Billing displays two competing pricing models, hard-deleting a client destroys CROA agreements, and cron jobs are unscheduled.

## Goal

Cut the dead CMS and legacy layers cleanly (without breaking static public pages, billing locks, or historical evidence links), consolidate configuration into `/workspace/settings`, and make the complete lead-to-client-to-onboarding-to-portal-to-billing lifecycle work end to end in a real browser against real PostgreSQL.

## User stories and acceptance criteria

### 1. As the firm owner, I want dead public CMS modules, legacy tables, and duplicate `/admin` navigation removed safely.

- Given the codebase after this track, when auditing routes and UI, then the DB-backed CMS pages and routes (`/admin/content`, `/admin/blog`, `/admin/faqs`, `/admin/testimonials`, `/admin/disclaimers`, `/admin/services`, `/admin/subscribers`, `/blog`, `/blog/[slug]`, `/newsletter/confirm`, `/unsubscribe`, `/api/workspace/{pages,blog-categories,blog-posts,faqs,testimonials,disclaimers,services,subscribers,cases}`, `/api/public/{testimonials,faqs,disclaimers}`, `/api/blog/*`, `/api/services`, `/api/newsletter/*`, `/api/portal/cases`, `/api/cron/purge-stale-subscribers`), `src/lib/admin-api.ts` (relocating `ContactFormSubmission`/`ConsultationStatus` types used by `/workspace/leads`), `src/lib/credit-monitoring-providers.ts`, `src/lib/credit-analysis-report/assemble-report.ts`, `src/lib/newsletter-*`, `<NewsletterSignup />` in `Footer.tsx`, and the `/blog` link in `Header.tsx` are removed.
- Given public pages (`/`, `/about`, `/how-it-works`, `/services`, `/faq`, `/contact`, `/privacy`, `/terms`, `/compliance`, `/sign-in`), when loaded in a browser, then they render cleanly with zero DB CMS queries (`services/page.tsx`, `page.tsx`, and `faq/page.tsx` render static content instead of querying retired tables/APIs).
- Given a staff user opening configuration routes, then Settings, Team, Letter Library, Email Templates (with working Create/Edit dialogs and automation rule toggles), and Fee Schedules live under `/workspace/settings/*` (capability-gated) and `/admin/*` redirects cleanly to `/workspace/settings/*`.
- Given code references to `sla_definitions`, `sla_instances`, `dispute_batches`, `dispute_letter_templates`, `client_cases`, `case_updates`, `client_documents`, `fee_configurations`, `client_billing_profiles`, `bookings`, and CMS tables, then:
  - SLA writes in `disputes/route.ts`, `disputes/[id]/route.ts`, and `dispute-escalation-runner.ts` are removed;
  - `disputes.batchId`, `letter_approvals.batchId`, and `invoices.billingProfileId` FK columns are dropped;
  - historical `client_documents.id` values in `evidence_packets` and `disputes.response_document_id` are remapped to migrated `client_identity_documents.id` rows in a guarded migration before `client_documents` is dropped;
  - legacy template seed scripts referencing `dispute_letter_templates` are updated or removed;
  - a generated Drizzle retirement migration drops the retired tables cleanly on empty-DB replay (owner applies to production separately).

### 2. As an operator, I want to convert leads, create and edit clients, manage engagements and stages, search by name or phone, and archive clients safely without losing CROA or billing records.

- Given a lead in `/workspace/leads`, when staff clicks "Convert to Client" (choosing `credit_restoration` or `credit_audit`), then `POST /api/workspace/leads/[id]/convert` atomically creates the `clients` row, creates the initial `service_engagements` row, sets the lead status to `'converted'` (added to `consultationStatusEnum` via migration), and navigates to the new client workspace.
- Given staff creating a client in `CreateClientModal` with an empty DOB or editing contact fields (including address, DOB, SSN last-4, assigned staff `assigned_to`) in `OverviewTab`, when submitted, then empty strings coerce to `null`, only editable schema fields are sent, HTTP 200 persists cleanly, and any 4xx/5xx refusal displays a visible error toast.
- Given a client with an active `service_engagement`, when staff views the client workspace or dashboard pipeline, then `StageStepper` controls allowed lifecycle stage transitions (running Compliance Gate checks when entering `ready_for_first_work` or later), `/api/workspace/dashboard/pipeline` and `loaders.ts` read/write `service_engagements.lifecycle_stage` (retiring `clients.stage`), and staff can create an additional engagement (such as Credit Restoration after a completed Credit Audit).
- Given staff typing a substring (case-insensitive) of a client's first name, last name, email, or normalized phone digits into `/workspace/clients` or `/workspace/messages`, when searched (decrypting bounded active-client sets or querying normalized blind tokens for exact/prefix matches), then matching clients are returned accurately and sorted by decrypted display name.
- Given staff archiving a client, when triggered, then `clients.archived_at` is set instead of hard-deleting the row, and `client_agreements`, `disclosure_acknowledgments`, `invoices`, `services_rendered_events`, and `client_fee_terms` all use `onDelete: 'restrict'` so no CROA contract or billing record can ever cascade-delete.

### 3. As an operator, I want to send CROA agreements from the client profile and manage invite-only access for both clients and team members.

- Given a client with a `service_engagement` and `client_fee_terms` (removing `POST /api/workspace/agreements`'s dependency on legacy `loadFeePlan`), when staff opens the client's Agreements section/tab and clicks "Send Agreement", then `POST /api/workspace/agreements` populates the template with the engagement's real `client_fee_terms`, saves status `pending`, and displays the agreement in `/portal/agreement`.
- Given a client without a linked `user_id`, when staff clicks "Invite to Portal", then `POST /api/workspace/clients/[id]/portal-invite` creates a single-use, 7-day expiring `portal_invites` token (with Revoke and Resend actions); accepting via `POST /api/portal/invite/accept` creates the user account, links `clients.userId` atomically, and redirects to `/portal`.
- Given Portal Invite unhappy paths: an expired token, an already-redeemed token, a client already linked to another user, or an email already registered to a different user, when submitted, then `POST /api/portal/invite/accept` refuses cleanly with HTTP 400/409 without mutating state.
- Given an admin needing to onboard a new `staff` or `admin` user once open `/sign-up` is disabled, when they use "Invite Team Member" in `/workspace/settings/team`, then `POST /api/workspace/team/invite` issues a single-use expiring `team_invites` link that creates the user with the assigned role.
- Given an unauthenticated visitor hitting `/sign-up` or `POST /api/auth/sign-up/email` without a valid invite flow, then open public registration is refused with HTTP 403 and `/sign-up` (plus links in `sign-in` and `profile`) directs users to use their invite link or contact the firm. E2E and auth tests use a dedicated test-only seed helper or valid invite token.
- Given a fresh database with zero `super_admin` users, when an external caller hits `POST /api/workspace/set-role`, then it refuses unless `BOOTSTRAP_SUPER_ADMIN_TOKEN` matches in constant time (or initial setup uses a CLI script).

### 4. As a client using `/portal`, I want a working engagement dashboard, full document upload/review visibility, smooth agreement signing and statutory cancellation, and staff messaging.

- Given a newly invited client with a `service_engagement` and zero legacy `client_cases` rows, when they log into `/portal`, then the dashboard loads server-side from `service_engagements` and displays onboarding blockers (`/api/portal/onboarding`), progress snapshot (`/api/portal/progress-snapshot`), documents, invoices, high-risk confirmations, and released audit reports instead of "No Active Cases".
- Given a client opening the Upload modal in `/portal`, when they choose a document type, then `proof_of_address` and `ssn_card` are both accepted by `POST /api/portal/documents/upload` and selectable in `PortalUploadModal`, mobile file inputs include `accept="image/*,application/pdf"` with `capture="environment"` for ID/POA photos (compatible with `Permissions-Policy: camera=()`), and `PortalDocuments` displays each document's `review_status` and `rejection_reason`.
- Given a client in `/portal`, when they open Messages or Notification Preferences tabs, then they can exchange messages with staff via `/api/portal/messages` and save preferences via `/api/portal/notification-preferences`.
- Given a client signing an agreement in `/portal/agreement`, when completing disclosures, then they can apply initials cleanly across acknowledged clauses; during the 3-business-day Cancellation Window, clicking "Cancel Agreement" calls `POST /api/portal/agreement/cancel`, marks the agreement `cancelled`, closes the engagement with reason `'cancelled_by_client'`, and halts disputes/billing.
- Given a client calling `POST /api/portal/agreement/cancel` after the 3-business-day cancellation deadline has passed, or on an unsigned or already-cancelled agreement, then the server refuses with HTTP 409 and explains why.

### 5. As an operator, I want one unified pay-per-deletion plus Demand-Draft billing flow and scheduled automated reminders.

- Given `billing-facts.ts` and `billing-readiness.ts` after removing `fee_configurations` and `client_billing_profiles`, when evaluating invoice readiness for a `credit_restoration` engagement, then `decideInvoicePayable` unconditionally enforces ADR 0006's per-deletion verification lock (never silently bypassing it because `feeModel` became `null`), and `credit_audit` engagements bill strictly after Report Release Approval.
- Given staff opening a client's Billing tab, when rendered, then only the unified Phase 1 pay-per-deletion + Credit Audit flow (`fee_schedules`, `client_fee_terms`, `deletion_charges`, `round_invoices`) and Phase 2 Bank Payments (`PaymentsPanel` with Demand Drafts primary + ACH) appear, with zero legacy fee plans or duplicate invoice lists.
- Given global `/workspace/billing`, when staff clicks any invoice row, then it navigates directly to `/workspace/clients/[id]/billing`.
- Given `vercel.json` and the cron routes (`/api/cron/client-reminders`, `/api/cron/dispute-escalations`, `/api/cron/nudge-stalled-clients`), when Vercel invokes each route via `GET` with valid `CRON_SECRET`, then every cron runs idempotently and returns HTTP 200 (never 405).
- Given `/workspace/compliance`, when loaded, then no metrics are hardcoded (`avg_response_time_hours: 24` removed or computed from real timestamps) and agreement alerts link to actual client agreements.

## Test seams

- **API route tests:** `leads/[id]/convert`, `clients` create/update/search/archive, `portal-invite` + `invite/accept` (all unhappy paths), `team/invite`, `agreements` create/send without legacy fee plans, `portal/agreement/cancel` (inside vs after window), `billing-readiness` per-deletion lock after legacy removal, `GET /api/cron/*`.
- **Browser `verify-live` test on real local Postgres:** Create lead -> convert -> send agreement -> invite client -> client accepts invite, signs agreement, uploads ID + proof of address + SSN card, sends message -> staff reviews docs, advances stage -> view single Billing tab with Demand Drafts.

## Decisions that constrain the build

- Governed by [ADR 0007](../adr/0007-collect-invoices-from-bank-accounts.md) and [ADR 0010](../adr/0010-invite-only-portal-single-billing-and-cms-retirement.md).
- Keep `payments_enabled` off by default; keep Demand Drafts blocked for `telemarketing` engagements (TSR 16 CFR 310.4(a)(9)).
- Land code removal of retired tables and data remapping of legacy `client_documents.id` before running any `DROP TABLE` migration; production migrations remain owner-executed.

## Out of scope

- Live ACH processor integration (Phase 2b, waiting on merchant account).
- Affiliate/referral tracking, SMS/Twilio, enterprise `goals`/`TeamActivity` sales-floor widgets.

## Open questions

- None blocking; static TSX pages (`/about`, `/how-it-works`, `/services`, `/faq`) stay lean with zero DB CMS queries unless the owner asks to remove them later.
