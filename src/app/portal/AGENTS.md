# Client Portal - Agent Development Guide

## Package identity
Client-facing collaboration portal (`/portal`) where clients track progress, complete onboarding, upload identity and credit documents, sign CROA agreements, confirm high-risk dispute claims, view released audit reports, view invoices, manage bank authorizations, and message staff.

## Patterns and conventions

### Auth and client scoping
- `src/app/portal/layout.tsx` owns page-level auth and redirects team roles to `/workspace`. Child pages must not duplicate `useAuth` gates.
- Every `/api/portal/*` route resolves the client with `eq(clients.userId, session.user.id)` (never by `clients.email`) and scopes all reads and writes to that `client.id`.
- A client may participate in onboarding, document uploads, agreement signing, high-risk confirmations, messaging, notification preferences, and bank authorizations, but may never mutate dispute strategy, lifecycle stages, compliance gates, or operational statuses (`CONTEXT.md`).

### CROA and security rules
- Agreement signing must record IP, user agent, timestamp, locked fee terms, and a 3-business-day cancellation deadline.
- Escape every user-supplied value before interpolating into HTML; never build a `RegExp` from user input or rely on regex HTML sanitization.
- Never leak other clients' records, unapproved audit reports (require Report Release Approval), or raw stack/SQL errors.
- Key portal screens on `service_engagements` and client records, not legacy `client_cases`.

## Key files
- Portal layout & nav: `src/app/portal/layout.tsx`, `src/components/portal/PortalNav.tsx`
- Portal pages: `src/app/portal/page.tsx`, `agreement/page.tsx`, `audit-report/page.tsx`, `payment-method/page.tsx`
- Portal APIs: `src/app/api/portal/`
- Agreement template: `src/lib/service-agreement-template.ts`
