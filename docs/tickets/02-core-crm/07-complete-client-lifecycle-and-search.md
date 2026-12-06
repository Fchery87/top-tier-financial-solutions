# 07: Complete client lifecycle, engagement stage UI, encrypted search, and safe archiving

Spec: [02-core-crm-and-bloat-removal.md](../../specs/02-core-crm-and-bloat-removal.md#2-as-an-operator-i-want-to-convert-leads-create-and-edit-clients-manage-engagements-and-stages-search-by-name-or-phone-and-archive-clients-safely-without-losing-croa-or-billing-records)
Blocked by: 06
Size: medium

## Goal

Make lead conversion, client creation/editing, `service_engagements` creation and stage transitions, encrypted client search, staff assignment, and CROA-safe client archiving work end to end in the staff workspace.

## Done when

- [ ] Migration adds `'converted'` to `consultationstatus` enum, adds `clients.archived_at`, drops `clients.stage`, and updates `onDelete: 'restrict'` on `client_agreements`, `disclosure_acknowledgments`, `invoices`, `services_rendered_events`, and `client_fee_terms` (verified via strict replay).
- [ ] `/workspace/leads` has a "Convert to Client" action calling `POST /api/workspace/leads/[id]/convert` that transactionally creates `clients` + initial `service_engagements` (`credit_restoration` or `credit_audit`), sets the lead to `'converted'`, and navigates to `/workspace/clients/[id]`.
- [ ] `POST /api/workspace/clients` optionally creates an initial `service_engagement` atomically; `CreateClientModal.tsx` coerces empty `date_of_birth` to `null` and surfaces API error toasts; `OverviewTab.tsx` sends only editable fields (including street/city/state/zip, DOB, SSN last-4, `assigned_to`) to `PUT /api/workspace/clients/[id]` and shows error toasts on failure.
- [ ] `StageStepper.tsx` supports interactive lifecycle stage transitions via `PATCH /api/workspace/service-engagements` (enforcing Compliance Gate when entering `ready_for_first_work` or later), `/api/workspace/dashboard/pipeline` and `src/lib/client-workspace/loaders.ts` use `service_engagements.lifecycle_stage`, and staff can open a new engagement (e.g., Credit Restoration after a completed Credit Audit).
- [ ] `/workspace/clients` and `/workspace/messages` search matches case-insensitive substrings across decrypted `firstName`, `lastName`, `email`, and normalized phone digits, and sorts by decrypted display name.
- [ ] Archiving a client sets `clients.archived_at` instead of hard-deleting rows (hidden from default lists with an "Include archived" toggle), guaranteeing signed CROA contracts and invoices are never deleted.
- [ ] Unhappy paths handled: converting an already-converted lead returns 409; advancing to `ready_for_first_work` with unmet Compliance Gate checks returns 409 listing blockers.
- [ ] Tests cover lead conversion, client create/edit with blank DOB, stage transitions, encrypted search, and soft-archive, and the full check suite passes.

## Notes

- Update `OverviewTab.tsx` to remove duplicate legacy `Onboarding & Readiness` / `buildTimeline` cards that overlap Phase 3's `ChecklistCards` and communications feed.
