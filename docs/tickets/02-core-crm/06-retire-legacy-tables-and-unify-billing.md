# 06: Retire legacy billing, case, and SLA tables, unify Billing tab, and schedule crons

Spec: [02-core-crm-and-bloat-removal.md](../../specs/02-core-crm-and-bloat-removal.md#5-as-an-operator-i-want-one-unified-pay-per-deletion-plus-demand-draft-billing-flow-and-scheduled-automated-reminders)
Blocked by: 05
Size: medium

## Goal

Remove all remaining code references to retired legacy tables (`fee_configurations`, `client_billing_profiles`, `client_cases`, `case_updates`, `client_documents`, `dispute_batches`, `dispute_letter_templates`, `bookings`, `sla_definitions`, `sla_instances`), keep ADR 0006's per-deletion billing lock intact without `loadFeePlan`, unify the Billing tab around pay-per-deletion + Demand Drafts/ACH, generate the guarded retirement migration, and schedule all cron routes via `vercel.json`.

## Done when

- [ ] `src/lib/billing-facts.ts` and `src/lib/billing-readiness.ts` treat every `credit_restoration` engagement as `pay_per_delete` (preserving ADR 0006's per-charge verification lock without reading `client_billing_profiles`), and `POST /api/workspace/agreements` validates and populates fee terms from `client_fee_terms` instead of legacy `loadFeePlan`.
- [ ] `BillingTab.tsx` removes legacy `FeePlanCard` and duplicate legacy invoice panels, presenting one unified pay-per-deletion + Credit Audit flow (`fee_schedules`, `client_fee_terms`, `deletion_charges`, `round_invoices`) alongside `PaymentsPanel` (Demand Drafts primary + ACH), and global `/workspace/billing` rows link directly to `/workspace/clients/[id]/billing`.
- [ ] All code references to `sla_definitions`/`sla_instances` (in `disputes/route.ts`, `disputes/[id]/route.ts`, `dispute-escalation-runner.ts`), `dispute_batches`, `dispute_letter_templates` (including dead audit helper), `/api/workspace/cases`, `/api/portal/cases`, `/api/workspace/clients/documents`, and `bookings` are removed.
- [ ] A guarded Drizzle migration remaps any legacy `client_documents.id` values in `evidence_packets` and `disputes.response_document_id` to `client_identity_documents.id`, drops `disputes.batch_id`, `letter_approvals.batch_id`, and `invoices.billing_profile_id`, and drops all retired CMS/legacy tables cleanly in empty-DB `replay-migrations.mjs`.
- [ ] `vercel.json` schedules `/api/cron/client-reminders`, `/api/cron/dispute-escalations`, and `/api/cron/nudge-stalled-clients`, all three export `GET` handlers using `src/lib/cron-auth.ts`, and `/workspace/compliance` removes hardcoded `avg_response_time_hours: 24` and links agreement alerts to client agreements.
- [ ] Unhappy path handled: creating an invoice for a `credit_restoration` engagement without verified `deletion_charges` still refuses with HTTP 409; cron calls with invalid `CRON_SECRET` return 401.
- [ ] Tests cover per-deletion lock enforcement without `client_billing_profiles`, `GET` cron routes, unified `BillingTab`, and strict migration replay, and the full check suite passes.

## Notes

- Never apply the retirement migration to production `DATABASE_URL`; include an owner rollout checklist note in the PR.
- Keep Demand Drafts and ACH intact behind ADR 0007 and `payments_enabled` controls.
