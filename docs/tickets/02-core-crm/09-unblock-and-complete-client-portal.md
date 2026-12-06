# 09: Unblock client portal from client_cases and wire full portal collaboration UX

Spec: [02-core-crm-and-bloat-removal.md](../../specs/02-core-crm-and-bloat-removal.md#4-as-a-client-using-portal-i-want-a-working-engagement-dashboard-full-document-uploadreview-visibility-smooth-agreement-signing-and-statutory-cancellation-and-staff-messaging)
Blocked by: 07, 08
Size: medium

## Goal

Remove the legacy `client_cases` dead-end on `/portal` so invited clients immediately see their active engagement workspace, wire the 4 built-but-unrendered portal APIs (`messages`, `onboarding`, `progress-snapshot`, `notification-preferences`), fix document upload/review visibility, and add smooth agreement signing plus statutory 3-day cancellation.

## Done when

- [ ] `/portal` loads server-side from the client's `service_engagements` (zero dependency on `client_cases`) with clean tabbed navigation (`Overview`, `Documents`, `Messages`, `Agreement`, `Audit Report`, `Billing & Payment`, `Preferences`) replacing the 9-card overflowing sidebar and 8-fetch client waterfall.
- [ ] Onboarding checklist (`/api/portal/onboarding`), computed progress snapshot (`/api/portal/progress-snapshot`), staff messaging (`/api/portal/messages`), and notification preferences (`/api/portal/notification-preferences`) are fully wired in `/portal`.
- [ ] `POST /api/portal/documents/upload` adds `'ssn_card'` to `ALLOWED_DOCUMENT_TYPES`; `PortalUploadModal.tsx` offers `id_document`, `proof_of_address`, `ssn_card`, `credit_report`, `dispute_letter`, `correspondence`, and `other`, with `accept="image/*,application/pdf"` and `capture="environment"` for mobile photo capture; `PortalDocuments.tsx` displays `review_status` and `rejection_reason` for every document.
- [ ] `/portal/agreement` adds inline disclosure review with a one-click "Apply my initials" convenience button, and after signing during the 3-business-day Cancellation Window displays a "Cancel Agreement" button calling `POST /api/portal/agreement/cancel` that marks the agreement `cancelled` and closes the engagement with `closureReason = 'cancelled_by_client'`.
- [ ] Unhappy paths handled: calling `POST /api/portal/agreement/cancel` after the 3-business-day window expires, or on an unsigned/already-cancelled agreement, returns HTTP 409; uploading disallowed file types returns 400 with clear inline feedback.
- [ ] Tests and real-browser `verify-live` pass at both 375px mobile and 1280px desktop widths (no horizontal scroll), and the full check suite passes.

## Notes

- Keep `capture="environment"` on `<input type="file">` (never `getUserMedia`, which is blocked by `Permissions-Policy: camera=()`).
- Verify client isolation: portal routes remain strictly scoped by `eq(clients.userId, session.user.id)`.
