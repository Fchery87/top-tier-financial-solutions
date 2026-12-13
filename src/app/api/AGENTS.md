# API Routes - Agent Development Guide

## Package identity
Next.js App Router API routes under `src/app/api/`: staff endpoints (`/api/workspace/*`), client portal endpoints (`/api/portal/*`), scheduled cron jobs (`/api/cron/*`), and Better Auth (`/api/auth/*`). Retired `/api/admin/*` routes return `410 Gone`.

## Patterns and conventions

### Auth and authorization
- **Workspace routes:** Always call `requireCapability('<capability>')` from `@/lib/admin-session` and return `capabilityDeniedResponse(...)` on denial.
- **Portal routes:** Resolve the session with `getPortalSessionUser()` from `@/lib/portal-session` (never `auth.api.getSession` directly: it skips the live ban check; an architecture test enforces this), look up the client via `eq(clients.userId, session.user.id)`, and scope every query and mutation to that `client.id`.
- **Cron routes:** Export `GET` (and `POST` if desired, since Vercel Cron invokes `GET`) and verify `Authorization: Bearer <CRON_SECRET>` using `crypto.timingSafeEqual`.

### Validation, rate limits, and error handling
- Validate request bodies with Zod (`readJsonBody` from `@/lib/request-validation`). Never trust client-supplied IDs without verifying `eq(table.clientId, clientId)`.
- Clamp pagination (`limit` between 1 and 100, `page >= 1`).
- Wrap auth, public, upload, AI, and payment endpoints with `rateLimited()` from `@/lib/rate-limit-middleware`.
- Never log with `console.error` or return raw `error.message` in 500 JSON. Use `logServerEvent()` from `@/lib/server-logger` and return a static generic message.
- For protected reads of PII, credit reports, letters, or bank details, call `recordSensitiveRead()` from `@/lib/sensitive-read-audit` before returning data; fail closed (500) if audit logging fails.

### File uploads
- Enforce explicit MIME allowlists and verify magic bytes with `contentMatchesDeclaredType()` from `@/lib/client-documents/file-safety`.
- Store uploads in R2 under sanitized/UUID keys and serve downloads with short TTL signed URLs, `attachmentDisposition()`, and neutral content types unless explicitly safe inline PDF/PNG/JPEG.

## Key files
- Auth & sessions: `src/lib/auth.ts`, `src/lib/admin-session.ts`, `src/lib/capabilities.ts`
- Database client & schema: `db/client.ts`, `db/schema.ts` (import via `@/db/client`, `@/db/schema`)
- Logging & audit: `src/lib/server-logger.ts`, `src/lib/sensitive-read-audit.ts`, `src/lib/admin-activity.ts`
- Request validation & rate limits: `src/lib/request-validation.ts`, `src/lib/rate-limit-middleware.ts`
