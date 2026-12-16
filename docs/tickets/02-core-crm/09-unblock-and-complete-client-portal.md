# 09: Unblock client portal from client_cases and wire full portal collaboration UX

Spec: [02-core-crm-and-bloat-removal.md](../../specs/02-core-crm-and-bloat-removal.md#4-as-a-client-using-portal-i-want-a-working-engagement-dashboard-full-document-uploadreview-visibility-smooth-agreement-signing-and-statutory-cancellation-and-staff-messaging)
Blocked by: 07, 08
Size: medium
Status: built (pending review)
Branch: feat/ticket-09-client-portal

## Goal

Remove the legacy `client_cases` dead-end on `/portal` so invited clients immediately see their active engagement workspace, wire the 4 built-but-unrendered portal APIs (`messages`, `onboarding`, `progress-snapshot`, `notification-preferences`), fix document upload/review visibility, and add smooth agreement signing plus statutory 3-day cancellation.

## Done when

- [x] `/portal` loads server-side from the client's `service_engagements` (zero dependency on `client_cases`) with clean tabbed navigation (`Overview`, `Documents`, `Messages`, `Agreement`, `Audit Report`, `Billing & Payment`, `Preferences`) replacing the 9-card overflowing sidebar and 8-fetch client waterfall.
- [x] Onboarding checklist (`/api/portal/onboarding`), computed progress snapshot (`/api/portal/progress-snapshot`), staff messaging (`/api/portal/messages`), and notification preferences (`/api/portal/notification-preferences`) are fully wired in `/portal`.
- [x] `POST /api/portal/documents/upload` adds `'ssn_card'` to `ALLOWED_DOCUMENT_TYPES`; `PortalUploadModal.tsx` offers `id_document`, `proof_of_address`, `ssn_card`, `credit_report`, `dispute_letter`, `correspondence`, and `other`, with `accept="image/*,application/pdf"` and `capture="environment"` for mobile photo capture; `PortalDocuments.tsx` displays `review_status` and `rejection_reason` for every document.
- [x] `/portal/agreement` adds inline disclosure review with a one-click "Apply my initials" convenience button, and after signing during the 3-business-day Cancellation Window displays a "Cancel Agreement" button calling `POST /api/portal/agreement/cancel` that marks the agreement `cancelled` and closes the engagement with `closureReason = 'cancelled_by_client'`.
- [x] Unhappy paths handled: calling `POST /api/portal/agreement/cancel` after the 3-business-day window expires, or on an unsigned/already-cancelled agreement, returns HTTP 409; uploading disallowed file types returns 400 with clear inline feedback.
- [ ] Tests and real-browser `verify-live` pass at both 375px mobile and 1280px desktop widths (no horizontal scroll), and the full check suite passes.

## Notes

- Keep `capture="environment"` on `<input type="file">` (never `getUserMedia`, which is blocked by `Permissions-Policy: camera=()`).
- Verify client isolation: portal routes remain strictly scoped by `eq(clients.userId, session.user.id)`.

## Evidence (build, 2026-12-15)

- Box 1: `src/app/portal/page.tsx` renders from `loadPortalOverview` (`src/lib/portal/overview.ts`, no `client_cases` import); seven tabs in `PORTAL_TABS` (`src/components/portal/PortalNav.tsx`, sideways-scrolling strip); tests `src/__tests__/lib/portal-overview.test.ts`, `src/components/portal/__tests__/PortalOverview.test.tsx`.
- Box 2: onboarding + progress render on Overview from the same loaders the `/api/portal/onboarding` and `/api/portal/progress-snapshot` routes call; Messages tab `PortalMessages.tsx` (`/api/portal/messages`), Preferences tab `PortalNotificationPreferences.tsx`; tests `PortalMessagesAndPreferences.test.tsx`, `src/__tests__/api/portal/messages.test.ts`, `notification-preferences.test.ts`.
- Box 3: one type list `src/lib/client-documents/portal-upload-types.ts` (adds `ssn_card`); modal `accept="image/*,application/pdf"` `capture="environment"`; `PortalDocuments.tsx` shows review status and rejection reason; tests `PortalUploadModal.test.tsx`, `src/__tests__/api/portal/documents-store.test.ts`.
- Box 4: `src/app/portal/agreement/page.tsx` inline disclosures, "Apply my initials", confirmed "Cancel Agreement"; `POST /api/portal/agreement/cancel` -> `src/lib/client-agreements/cancel-store.ts` marks `cancelled` and closes the engagement with `closure_reason = 'cancelled_by_client'` in one transaction; tests `agreement-cancel.test.ts`, `cancel-store.test.ts`, `PortalAgreementPage.test.tsx`.
- Box 5: 409 for `window_closed`, `not_signed`, `already_cancelled` (`agreement-cancel.test.ts`, `client-cancellation.test.ts`; refused exactly at the deadline); disallowed upload types 400 with the message shown inline in the modal (`documents-store.test.ts`, `PortalUploadModal.test.tsx`).
- Box 6 (open): `e2e/portal.spec.ts` covers all seven tabs at 375px and 1280px (`scrollWidth <= clientWidth`), the upload modal and Cancel Agreement; it runs in the CI E2E workflow (`.github/workflows/e2e.yml`), which seeds the portal client file and engagement (`scripts/e2e-seed-users.mjs`). Neither the full suite nor Playwright was run locally (machine memory); CI settles this box.
- Local checks (2026-12-15): `npm run typecheck` and `npm run lint` pass; targeted Vitest: `src/__tests__/api/portal`, `src/components/portal`, `src/__tests__/app`, `src/__tests__/architecture`, `src/__tests__/e2e-seed-guard.test.ts` 37 files / 298 tests; `src/__tests__/lib` 45 files / 329 tests; billing-readiness, compliance-gate and client-requests 9 files / 157 tests; all pass.

## Build notes

- Billing after a client cancels: nothing in billing is loosened. Cancel touches no invoice, deletion charge or `client_fee_terms` row (fee terms stay as the immutable record of what was signed). Every payable path (`createInvoice`, `issueRoundInvoice`, `applyLedgerCommand`, `collect-invoice`, the portal invoice view) calls `loadPayableFacts`, which re-syncs the Compliance Gate: the agreement is no longer `signed`, so `service_agreement_signed` fails, and a closed engagement without a Services Rendered event adds `engagement_closed_without_service`. Inside the 3-business-day window no Services Rendered event can exist (the gate's `cancellation_window_complete` blocks first work), so no fee can be charged. Staff get an urgent task to stop work and confirm no fee.
- Known edge (owner to confirm): the gate reads the client's newest `signed` agreement, not the one tied to the engagement, so a client with a second signed agreement (for example a credit audit) could pass `service_agreement_signed` for the cancelled engagement; the closed-engagement and no-Services-Rendered blockers still apply.
- Cancellation deadline is the one stored at signing (weekends skipped, federal holidays not); holiday-aware counting is a follow-up, not changed here.
- Client isolation: every `/api/portal/*` route except the pre-session `invite/accept` resolves the user through `getPortalSessionUser` and the client by `eq(clients.userId, session.user.id)`. The agreement GET now uses `findPortalClientId` (oldest client row) like cancel and Overview. Follow-up: `messages`, `notification-preferences`, `feedback`, `letters`, `invoices`, `bank-authorization`, `audit-report`, `agreement/sign` and `high-risk-confirmations` still take an unordered first client row; correctly scoped, but not deterministic for a user with several client rows.
- Not test-first: the E2E spec and the seed change (written after the UI; they need CI to run). The agreement GET fix was test-first (red, then green).
- Overview loads onboarding through `syncComplianceGate`, an idempotent upsert, during the server render (same as the existing onboarding route).
