# 0010: Invite-Only Portal, Single Pay-Per-Deletion Billing Model, and Retirement of Legacy CMS and Case Tables

Status: accepted
Date: 2026-12-06

## Context

Top Tier Financial Solutions is operated for our own credit repair firm, not as a multi-tenant SaaS or publishing platform. Over prior iterations the repository accumulated three competing layers:

- A database-backed public marketing CMS (`pages`, `blog_*`, `faq_items`, `testimonials`, `disclaimers`, `services`, newsletter double-opt-in/subscribers/campaigns) with 7 unlinked `/admin/*` pages and a page builder zero public routes read.
- Legacy `client_cases` / `case_updates` / `client_documents` tables alongside `service_engagements` / `client_identity_documents`, causing `/portal` to dead-end on "No Active Cases" for every new client.
- Legacy monthly `fee_configurations` / `client_billing_profiles` alongside Phase 1 pay-per-deletion `fee_schedules` / `client_fee_terms`, even though the company charges strictly pay-per-deletion per bureau plus a separate Credit Audit fee, collecting primarily via Demand Drafts (and ACH when connected).
- Open public `/sign-up` alongside `POST /api/workspace/set-role` bootstrap logic, leaving portal accounts unlinked from `clients` records and widening the attack surface on SSN and credit data.

## Decision

1. **Invite-only client portal.** Disable open public `/sign-up`. Staff invite clients directly from the client workspace via a time-limited, single-use signed invite token (`Portal Invite`) that creates the user account, links `clients.userId` atomically, and lands the client on onboarding/agreement signing. Initial `super_admin` provisioning moves strictly to a CLI script or env-gated bootstrap token.
2. **One billing model, Demand Drafts primary.** Keep Phase 1 pay-per-deletion per bureau (`fee_schedules`, `client_fee_terms`, `deletion_charges`, `round_invoices`) plus paid Credit Audit fees, with Demand-Draft check printing front and center alongside ACH (behind ADR 0007 and CROA/TSR gates). Remove legacy `fee_configurations` and `client_billing_profiles`.
3. **Retire legacy case tables and the database-backed public CMS.** Key `/portal` on `service_engagements` and `client_identity_documents`; remove `client_cases`, `case_updates`, `client_documents`, `dispute_batches`, `dispute_letter_templates`, `bookings`, `sla_definitions`, `sla_instances`, and the DB-backed marketing CMS + newsletter stack. Keep minimal static public landing, contact, legal, and sign-in pages untouched. Consolidate `/admin` configuration screens into `/workspace/settings`.
4. **Soft-archive clients instead of hard-deleting.** Never cascade-delete signed CROA contracts (`client_agreements`, `disclosure_acknowledgments`) or billing records.

## Options considered

1. **Remove dead CMS and legacy layers before fixing core flows (chosen):** Shrinks the codebase by ~30%, removes split-brain UI and schema bugs, and reduces security review surface. Cost: requires one clean retirement migration (owner-applied) and updating any remaining tests/references to deleted routes.
2. **Leave legacy tables and CMS in place and patch around them:** Avoids deletion work now. Cost: preserves dual billing UI, broken portal queries, 24 unnecessary API routes, and ongoing maintenance drag.

## Consequences

- Every client flow has one source of truth: `service_engagements` for lifecycle, `client_identity_documents` for documents, `fee_schedules` / `client_fee_terms` for pricing, and `dispute_cycles` for rounds.
- Removing database tables from production requires explicit owner approval and a tested migration with backup; code removal lands first so zero live queries touch retired tables before any `DROP TABLE` migration runs.
- If the firm later wants a marketing blog or newsletter, host it separately from the PII-bearing CRM application.
