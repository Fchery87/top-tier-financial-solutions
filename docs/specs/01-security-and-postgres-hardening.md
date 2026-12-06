# Spec: Security and PostgreSQL Hardening

Status: agreed
Related: [AGENTS.md](../../AGENTS.md), [ADR 0007](../adr/0007-collect-invoices-from-bank-accounts.md), [ADR 0010](../adr/0010-invite-only-portal-single-billing-and-cms-retirement.md)

## Problem

A full `security-pass` and code review uncovered one Critical stored XSS bug in agreement signing, seven High security bugs (HTML report XSS, RegExp contract tampering, exposed secret settings, unrestricted message attachment uploads, unencrypted credit-report PII, cross-client report comparison IDOR, unredacted Sentry server errors), and a fatal raw-SQL lock bug in `saveDisputeLetter` that crashes Letter Studio against real PostgreSQL. Client PII is also written to `localStorage` by the dispute wizard.

## Goal

Eliminate every Critical, High, and blocking Medium security and real-PostgreSQL failure before any real client data or daily staff operations run on the system.

## User stories and acceptance criteria

### 1. As a staff member using Letter Studio, I want manual saves, AI rewrites, and revision reverts to succeed on real PostgreSQL without SQL errors.

- Given a dispute linked to a `negative_items` row in real PostgreSQL, when staff saves edits via `PUT /api/workspace/disputes/[id]/letter`, rewrites via `POST .../rewrite`, or reverts via `POST .../revert`, then `lockDispute` executes with table-qualified column names (`disputes.id`, `disputes.creditor_name`, `disputes.bureau`, etc.) and `FOR UPDATE OF disputes`, persists the new revision, and returns HTTP 200.
- Given a dispute with `negative_item_id = NULL`, when `lockDispute` runs on real PostgreSQL, then the `LEFT JOIN` succeeds without Postgres errors `42702` or `0A000`.
- Given an already-sent dispute, when staff attempts to save or rewrite its letter, then the server refuses with HTTP 409 and leaves the letter unchanged.

### 2. As the firm owner, I want agreement signing and HTML credit/audit reports to be immune to stored XSS and contract tampering.

- Given a client posting `signatureData: "<svg/onload=alert(1)>"` or malicious `initials` or `User-Agent` to `POST /api/portal/agreement/sign`, when the agreement is signed and rendered in `/portal/agreement` or `/workspace`, then every interpolated value is HTML-escaped, `sanitizeHtml` uses a vetted HTML parser allowlist (not regex), and zero script tags or event-handler attributes survive.
- Given a client posting `initials: { "}}|[\\s\\S]+|{{": "I owe $0" }` to `POST /api/portal/agreement/sign`, when the route validates keys, then it accepts only keys matching `^[a-z0-9_]{1,64}$` and plain-text values of 1 to 6 ASCII letters, rejects invalid keys/values with HTTP 400, and uses literal `replaceAll()` (never `new RegExp()`).
- Given a drawn signature payload that does not match `^data:image/(png|jpeg);base64,[A-Za-z0-9+/=]+$`, when posted to `POST /api/portal/agreement/sign`, then the server rejects it with HTTP 400.
- Given a credit report containing `<script>` or `<img onerror=...>` inside a creditor name, address, employer, or inquiry, when staff or a client views the audit report (`GET /api/workspace/clients/[id]/audit-report`, `GET /api/portal/audit-report/view`) or credit analysis HTML report, then all dynamic fields are HTML-escaped, `client.phone` is decrypted (never raw ciphertext), and the response sends `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'self'`.

### 3. As the firm owner, I want secret settings, consumer PII, and error telemetry encrypted and scrubbed at rest and in transit.

- Given a setting saved with `isSecret: true`, when written via `setSetting()`, then it is encrypted at rest (not only `llm.api_key`), `GET /api/workspace/settings` and `GET /api/workspace/settings?category=...` omit `settingValue` for secret rows, and `scripts/rotate-encryption-keys.ts` rotates all `isSecret = true` settings.
- Given a credit report import writing `consumer_profiles` and `personal_info_disputes`, when rows are persisted, then `firstName`, `lastName`, `ssnLast4`, `dateOfBirth` (migrated to `text`), `addressStreet`, `employer`, and `personal_info_disputes.value` are encrypted via `encrypt()` and registered in `scripts/rotate-encryption-keys.ts`.
- Given `detectPiiDiscrepancies()` comparing `consumer_profiles` across bureaus, when it runs on encrypted rows, then it decrypts values in memory before set comparison (preventing random-IV false positives) and stores masked/redacted summaries rather than raw SSN/DOB plaintext in `bureau_discrepancies`.
- Given an uncaught server error inside a route handling SSNs, DOBs, or bank routing/account numbers, when captured by `sentry.server.config.ts` or logged by `server-logger.ts`, then `sendDefaultPii` is `false`, cookies/auth headers/Drizzle bound parameters and sensitive keys (`routing`, `account`, `dob`, `birth`, `bank`, `password`, `passcode`, `apiKey`, `key`) are stripped, and all 9 routes currently returning `error.message` in 500 JSON return a static generic message instead.
- Given a staff user using the Dispute Wizard, when they select a client, items, or custom instructions, then zero client names, IDs, or dispute instructions are written to `localStorage` (`useWizardDraft` drops `localStorage` persistence and removes the no-op `/api/workspace/disputes/draft` stub; item selection persists in server-side draft `dispute_cycles`).

### 4. As the firm owner, I want uploads, cross-client boundaries, outbound LLM calls, banned users, rate limits, and audit logs enforced consistently.

- Given a file uploaded to `POST /api/workspace/messages/attachments`, `POST /api/workspace/clients/[id]/documents`, `POST /api/workspace/disputes/evidence/upload`, or `POST /api/workspace/clients/[id]/deletion-charges/letter`, when its MIME type is outside the allowlist (rejecting `text/html`, `image/svg+xml`, executables) or its leading bytes fail `contentMatchesDeclaredType()`, then the route returns HTTP 400; valid uploads store under UUID R2 keys (never raw `fileName`), and `GET /api/workspace/messages/attachments` returns 60-second signed URLs with `attachmentDisposition()` and safe content types.
- Given a staff call to `GET /api/workspace/clients/[id]/compare-reports?report1=X&report2=Y` or `POST /api/workspace/disputes/analyze-items`, when any referenced report or item belongs to a different client, then the server returns HTTP 404.
- Given an admin attempting to write any `llm.*` key via generic `PUT /api/workspace/settings`, or setting `llm.api_endpoint` to non-HTTPS or a loopback/RFC1918/link-local/ULA address via `/api/workspace/settings/llm`, then the server returns HTTP 400 and `provider-adapter.ts` re-validates the resolved URL before outbound fetch.
- Given a user with `user.banned = true` and `banExpires` either `NULL` or in the future, when they call any `/api/workspace/*`, `/api/portal/*`, or layout route with an existing session cookie (bypassing Better Auth's 5-minute cookie cache via DB check), then access is denied with 401/403; when `banExpires` is in the past, access succeeds normally.
- Given a staff read of `GET /api/workspace/disputes/[id]` (when `letterContent` is present), `GET /api/workspace/clients/[id]/compare-reports`, or `GET /api/workspace/messages/attachments`, then `recordSensitiveRead()` runs before returning data (failing closed with 500 if audit fails). All workspace `DELETE` handlers (`clients/[id]`, `credit-reports/[id]`, `disputes/[id]`, `agreements/[id]`, `tasks/[id]`, `notes/[id]`) write an `admin_activity_log` row.
- Given repeated hits exceeding `sensitiveLimiter` on `disputes/generate-letter`, `disputes/[id]/letter/rewrite`, `settings/llm/test`, `credit-reports/[id]/parse`, `portal/bank-authorization`, `payments/collect`, `payments/attempts/[attemptId]/draft`, or exceeding `uploadLimiter` on `clients/[id]/documents` and `deletion-charges/letter`, then `rateLimited()` returns HTTP 429.
- Given `?limit=999999` or `?limit=abc` on workspace list routes (`clients`, `agreements`, `billing`, `tasks`), then `limit` clamps to `1..100` and invalid numbers fall back to the default; all cron routes compare `CRON_SECRET` via `crypto.timingSafeEqual`; `isInternalPath()` rejects `/\` backslash paths; `proxy.ts` matches exact audit-report paths and uses configured `NEXT_PUBLIC_APP_URL` host for HTTPS redirects.

## Test seams

- **Real Postgres integration test (`verify-live`):** `saveDisputeLetter` lock query against an actual Postgres instance (both non-null and null `negative_item_id`) plus strict migration replay on an empty Postgres.
- **Route handler tests:** `agreement/sign`, `audit-report`, `portal/audit-report/view`, `workspace/settings`, `messages/attachments`, `compare-reports`, `analyze-items`, `settings/llm`, `disputes/[id]`, banned-user enforcement, rate-limit 429 checks.
- **Unit tests:** `sanitizeHtml()`, `server-logger.ts`, `sentry.server.config.ts` `beforeSend`, `detectPiiDiscrepancies()` on encrypted profiles, `isInternalPath()`, `useWizardDraft` asserting zero `localStorage` writes.

## Decisions that constrain the build

- Replacing regex HTML sanitization requires vetting a real HTML sanitizer package (`sanitize-html` or `isomorphic-dompurify`) via Shipwright `vet-dependency` before adding it to `package.json`.
- `consumer_profiles.date_of_birth` migrates to `text` (matching `clients.date_of_birth`) via `npm run db:generate`; migrations are tested locally and applied to production only by the owner.
- Team MFA (`MFA_REQUIRED_FOR_TEAM`) remains operator-controlled globally, while high-sensitivity capabilities (`payments:reveal_bank_details` and `team:manage`) enforce TOTP MFA by default in production (`NODE_ENV === 'production'`) unless explicitly overridden for local testing.

## Out of scope

- Nonce-based CSP across Cal.com embeds and analytics (HTML reports get their own strict response CSP header now).
- Rotating existing production encryption keys (owner-executed via `npm run security:rotate-encryption`).

## Open questions

- None; all security fixes are mandatory blockers.
