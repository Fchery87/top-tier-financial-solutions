# 05: Remove DB public CMS and dead modules, and consolidate settings under /workspace/settings

Spec: [02-core-crm-and-bloat-removal.md](../../specs/02-core-crm-and-bloat-removal.md#1-as-the-firm-owner-i-want-dead-public-cms-modules-legacy-tables-and-duplicate-admin-navigation-removed-safely)
Blocked by: none
Size: medium
Status: done
Branch: `feat/wave-a-boundaries-and-cms-removal`

## Goal

Strip the unused database-backed marketing CMS, newsletter stack, and dead library modules, convert public marketing pages to zero-DB static TSX, and consolidate `/admin/*` configuration into `/workspace/settings/*` with working Email Templates CRUD.

## Done when

- [x] Deleted: `/admin/{content,blog,faqs,testimonials,disclaimers,services,subscribers}`, `/blog`, `/blog/[slug]`, `/newsletter/confirm`, `/unsubscribe`, `/api/workspace/{pages,blog-categories,blog-posts,faqs,testimonials,disclaimers,services,subscribers}`, `/api/public/{testimonials,faqs,disclaimers}`, `/api/blog/*`, `/api/services`, `/api/newsletter/*`, `/api/cron/purge-stale-subscribers`, `src/lib/newsletter-*`, `src/lib/credit-monitoring-providers.ts`, `src/lib/credit-analysis-report/assemble-report.ts`, and `src/lib/admin-api.ts` (relocating `ContactFormSubmission` and `ConsultationStatus` types to `src/lib/leads-types.ts` for `/workspace/leads`).
- [x] Public pages (`/`, `/about`, `/how-it-works`, `/services`, `/faq`, `/contact`, `/privacy`, `/terms`, `/compliance`, `/sign-in`) render statically with zero DB CMS queries; `<NewsletterSignup />` is removed from `Footer.tsx` and `/blog` is removed from `Header.tsx`.
- [x] Settings, Team, Letter Library, Email Templates, and Fee Schedules are accessible under `/workspace/settings/*` (capability-gated) and `/admin/*` redirects cleanly to the corresponding `/workspace/settings/*` routes.
- [x] Email Templates UI supports creating and editing templates (`Create Template` and `Edit Template` wired to API) plus viewing/toggling `email_automation_rules` (including `document_rejected`, `request_reminder`, `invoice_issued`, and payment notices).
- [x] Unhappy path handled: users without `settings:write` or `team:manage` receive 403/redirect when hitting settings mutation endpoints or routes.
- [x] Tests and production `next build` pass with zero dangling imports or broken routes.

## Notes

- Update `src/components/workspace/AdminSidebar.tsx` and `CommandPalette.tsx` to point to `/workspace/settings/*`.
- Do not drop database tables yet in this ticket; Ticket 06 handles the guarded retirement migration after all legacy code references are cleared.

## Build notes (2026-12-13)

- Box 6 is partial: `npm run typecheck` (dangling-import check) and `npm run lint` pass, and every touched or affected Vitest suite passes. The full `npm run test` and `next build` were not run in the lane (machine memory); the coordinator verifies them.
- `/admin` is gone as a route tree (including `src/app/admin/layout.tsx`, which ticket 04 also edits: on merge, keep the deletion). `next.config.ts` `adminRedirects()` sends `/admin/{settings,team,letter-library,email-templates,fee-schedules}` to `/workspace/settings/*` and any other `/admin/*` path to `/workspace/settings`. Moved casework redirects are unchanged.
- `/workspace/settings/layout.tsx` requires `settings:write` (the old `/admin` gate was `content:write`, the same roles); Team & Roles additionally requires `team:manage`. Fee Schedules moved out of the System page into its own `/workspace/settings/fee-schedules` page.
- New routes: `POST /api/workspace/email-templates`, `PATCH /api/workspace/email-templates/[id]`, `GET|POST /api/workspace/email-automation-rules`, `PATCH /api/workspace/email-automation-rules/[id]` (settings:write for mutations, settings:read for reads; Zod; admin activity log with subject type `automation`). Queries live in `src/lib/email-templates/store.ts`.
- Static copy: FAQ answers rewritten from the old fallbacks to drop timeline, money-back, and "fastest way to improve" claims. The home page's named sample testimonials were replaced by unattributed firm commitments (fabricated endorsements are not factual). Services copy drops "creditor interventions" (ADR 0004) and "score change alerts".
- `/api/workspace/stats` no longer counts testimonials, FAQs, or pages (no consumer read those fields).
- Not in this ticket's list, left for later tickets: `/api/workspace/cases` and `/api/portal/cases` (spec story 1 lists them; ticket 06/portal work), `content:*` capabilities, and the `src/components/admin/` folder name.

- Verified by PR #58 CI (run 49151195242): lint, typecheck, full Vitest suite (389 files) and `next build` passed; empty-DB migration replay passed.
