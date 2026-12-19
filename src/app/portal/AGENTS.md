# Client Portal - Agent Development Guide

## Package identity
Client-facing collaboration portal (`/portal`) where clients track progress, complete onboarding, upload identity and credit documents, sign CROA agreements, confirm high-risk dispute claims, view released audit reports, view invoices, manage bank authorizations, and message staff.

## Patterns and conventions

### Auth and client scoping
- `src/app/portal/layout.tsx` owns page-level auth and redirects team roles to `/workspace`. Child pages must not duplicate `useAuth` gates.
- Every `/api/portal/*` route and portal loader resolves the client through `findPortalClientId` (`src/lib/portal/client.ts`: `eq(clients.userId, session.user.id)`, never `clients.email`; non-archived rows first, then oldest) and scopes all reads and writes to that id. Only `invite/accept`, which runs before a session exists, is exempt.
- A client may participate in onboarding, document uploads, agreement signing, high-risk confirmations, messaging, notification preferences, and bank authorizations, but may never mutate dispute strategy, lifecycle stages, compliance gates, or operational statuses (`CONTEXT.md`).

### CROA and security rules
- Agreement signing must record IP, user agent, timestamp, locked fee terms, and a CROA cancellation deadline computed by `computeCancellationDeadline` (`src/lib/client-agreements/business-days.ts`: end of the 3rd business day after signing, skipping weekends and US federal holidays, 23:59:59.999 Pacific/Pago_Pago, signing date taken in Pacific/Guam). Readers use `effectiveCancellationDeadline`, the later of the stored and recomputed deadline.
- Escape every user-supplied value before interpolating into HTML; never build a `RegExp` from user input or rely on regex HTML sanitization.
- Never leak other clients' records, unapproved audit reports (require Report Release Approval), or raw stack/SQL errors.
- Key portal screens on `service_engagements` and client records, not legacy `client_cases`.

## Key files
- Portal layout & nav: `src/app/portal/layout.tsx`, `src/components/portal/PortalNav.tsx`
- Portal tabs (`PORTAL_TABS` in `PortalNav.tsx`): Overview `page.tsx`, `documents/`, `messages/`, `agreement/`, `audit-report/`, `payment-method/` (Billing & Payment), `preferences/`
- Server loaders: `src/lib/portal/overview.ts` (Overview and Documents render on the server from these; the matching `/api/portal/*` GET routes call the same functions), `src/lib/portal/client.ts` (`findPortalClientId`)
- Cancellation: `POST /api/portal/agreement/cancel` -> `src/lib/client-agreements/cancel-store.ts` (uses the effective deadline; closes the engagement with `closure_reason = 'cancelled_by_client'`)
- Upload types: `src/lib/client-documents/portal-upload-types.ts` is the only list of portal document types (route, registration route and modal)
- Portal APIs: `src/app/api/portal/`
- Agreement template: `src/lib/service-agreement-template.ts`
