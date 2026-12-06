# 05: Remove DB public CMS and dead modules, and consolidate settings under /workspace/settings

Spec: [02-core-crm-and-bloat-removal.md](../../specs/02-core-crm-and-bloat-removal.md#1-as-the-firm-owner-i-want-dead-public-cms-modules-legacy-tables-and-duplicate-admin-navigation-removed-safely)
Blocked by: none
Size: medium

## Goal

Strip the unused database-backed marketing CMS, newsletter stack, and dead library modules, convert public marketing pages to zero-DB static TSX, and consolidate `/admin/*` configuration into `/workspace/settings/*` with working Email Templates CRUD.

## Done when

- [ ] Deleted: `/admin/{content,blog,faqs,testimonials,disclaimers,services,subscribers}`, `/blog`, `/blog/[slug]`, `/newsletter/confirm`, `/unsubscribe`, `/api/workspace/{pages,blog-categories,blog-posts,faqs,testimonials,disclaimers,services,subscribers}`, `/api/public/{testimonials,faqs,disclaimers}`, `/api/blog/*`, `/api/services`, `/api/newsletter/*`, `/api/cron/purge-stale-subscribers`, `src/lib/newsletter-*`, `src/lib/credit-monitoring-providers.ts`, `src/lib/credit-analysis-report/assemble-report.ts`, and `src/lib/admin-api.ts` (relocating `ContactFormSubmission` and `ConsultationStatus` types to `src/lib/leads-types.ts` for `/workspace/leads`).
- [ ] Public pages (`/`, `/about`, `/how-it-works`, `/services`, `/faq`, `/contact`, `/privacy`, `/terms`, `/compliance`, `/sign-in`) render statically with zero DB CMS queries; `<NewsletterSignup />` is removed from `Footer.tsx` and `/blog` is removed from `Header.tsx`.
- [ ] Settings, Team, Letter Library, Email Templates, and Fee Schedules are accessible under `/workspace/settings/*` (capability-gated) and `/admin/*` redirects cleanly to the corresponding `/workspace/settings/*` routes.
- [ ] Email Templates UI supports creating and editing templates (`Create Template` and `Edit Template` wired to API) plus viewing/toggling `email_automation_rules` (including `document_rejected`, `request_reminder`, `invoice_issued`, and payment notices).
- [ ] Unhappy path handled: users without `settings:write` or `team:manage` receive 403/redirect when hitting settings mutation endpoints or routes.
- [ ] Tests and production `next build` pass with zero dangling imports or broken routes.

## Notes

- Update `src/components/workspace/AdminSidebar.tsx` and `CommandPalette.tsx` to point to `/workspace/settings/*`.
- Do not drop database tables yet in this ticket; Ticket 06 handles the guarded retirement migration after all legacy code references are cleared.
