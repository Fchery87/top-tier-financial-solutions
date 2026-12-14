# 04: Harden uploads, cross-client scoping, SSRF, banned users, audit logs, and rate limits

Spec: [01-security-and-postgres-hardening.md](../../specs/01-security-and-postgres-hardening.md#4-as-the-firm-owner-i-want-uploads-cross-client-boundaries-outbound-llm-calls-banned-users-rate-limits-and-audit-logs-enforced-consistently)
Blocked by: none
Size: medium
Status: done

## Goal

Enforce consistent boundary security across file uploads, cross-client API routes, outbound LLM endpoints, banned-user sessions, production MFA on sensitive capabilities, sensitive-read/delete auditing, rate limiting, and redirect/cron hygiene.

## Done when

- [x] `POST /api/workspace/messages/attachments`, `src/lib/client-documents/staff-upload.ts`, `POST /api/workspace/disputes/evidence/upload`, and `POST /api/workspace/clients/[id]/deletion-charges/letter` enforce MIME allowlists and `contentMatchesDeclaredType()`, store files under UUID R2 keys in `src/lib/r2-storage.ts`, and `GET /api/workspace/messages/attachments` serves 60-second signed URLs with `attachmentDisposition()` and safe content types.
- [x] `GET /api/workspace/clients/[id]/compare-reports` scopes both reports with `eq(creditReports.clientId, clientId)` (returning 404 on mismatch) and calls `recordSensitiveRead()`; `POST /api/workspace/disputes/analyze-items` filters `itemIds` by `clientId` (returning 404 on mismatch).
- [x] Generic `PUT /api/workspace/settings` rejects any `llm.*` key with HTTP 400; `/api/workspace/settings/llm` and `src/lib/letter-rendering/provider-adapter.ts` reject non-HTTPS, loopback, RFC1918, link-local (`169.254.0.0/16`), and private IPv6 hosts.
- [x] `requireCapability()`, workspace/admin/portal layouts, and a shared portal session helper query DB `user.banned` / `user.banExpires` (bypassing Better Auth's 5-minute cookie cache) so actively banned users receive 401/403 while expired bans (`banExpires < now`) continue normally; `payments:reveal_bank_details` and `team:manage` enforce TOTP MFA by default when `NODE_ENV === 'production'`.
- [x] `recordSensitiveRead()` runs on `GET /api/workspace/disputes/[id]` (when `letterContent` is present), `GET /api/workspace/clients/[id]/compare-reports`, and `GET /api/workspace/messages/attachments` (failing closed with 500 on audit write error); all workspace `DELETE` endpoints write an `admin_activity_log` row.
- [x] `rateLimited(sensitiveLimiter)` guards `disputes/generate-letter`, `disputes/[id]/letter/rewrite`, `settings/llm/test`, `credit-reports/[id]/parse`, `portal/bank-authorization`, `payments/collect`, and `payments/attempts/[attemptId]/draft`; `rateLimited(uploadLimiter)` guards `clients/[id]/documents` and `deletion-charges/letter`.
- [x] Shared pagination helper clamps `limit` to `1..100` (`clients`, `agreements`, `billing`, `tasks`); shared `src/lib/cron-auth.ts` uses `crypto.timingSafeEqual` across all cron routes; `isInternalPath()` rejects `/\` backslash paths; `src/proxy.ts` matches exact audit-report paths and derives HTTPS redirect host from `NEXT_PUBLIC_APP_URL`.
- [x] Tests cover each unhappy path (bad MIME/magic bytes, cross-client IDs, SSRF URLs, active vs expired ban, 429 rate limits, invalid `limit`), and the full check suite passes.

## Notes

- Verify `src/lib/r2-storage.ts` still supports existing tests after switching to UUID object keys.
- Build notes (ticket 04 lane, 2026-12-13):
  - Banned users (box 4, partial): the DB ban check (`src/lib/user-ban.ts`, one primary-key read) runs in `requireCapability()`, the workspace and portal layouts, and every `/api/portal/*` route through the new `getPortalSessionUser()` (`src/lib/portal-session.ts`). **Skipped at the time: `src/app/admin/layout.tsx`**; ticket 05 has since deleted that layout (and the rest of `src/app/admin/**`), and the replacement `/workspace/settings` layout checks bans, so nothing is left to do here; every `/api/workspace/*` call made from admin pages is still refused by `requireCapability()`. The TOTP rule for `payments:reveal_bank_details` and `team:manage` is on whenever `NODE_ENV === 'production'`, whatever `MFA_REQUIRED_FOR_TEAM` says; `MFA_REQUIRED_FOR_SENSITIVE=true` turns it on locally. Layouts redirect banned users to `/sign-in?error=account_suspended` (the sign-in page now shows "Your account is suspended. Contact the firm for help." for that code).
  - Cron (box 7, partial): `src/lib/cron-auth.ts` is applied to client-reminders, dispute-escalations and nudge-stalled-clients. **Skipped at the time: `/api/cron/purge-stale-subscribers`**, which ticket 05 has since deleted with the newsletter (its `docs/DEPLOY.md` entry is gone too); `src/__tests__/api/cron/cron-auth-routes.test.ts` exempts it by name. The rest of box 7 (pagination, `isInternalPath()`, proxy) is done.
  - Delete audits commit in the same transaction as the delete; credit-report file removal from R2 now happens after the rows are deleted.
  - `rateLimited()` now forwards the route context (dynamic routes) and no longer re-runs the handler when the handler throws (it used to call it a second time from its catch). `portal/bank-authorization` POST and DELETE are both limited.
  - Evidence uploads no longer accept `text/html` (the Dispute Detail evidence picker `accept` list was updated to match).
  - The suite-wide test setup (`src/__tests__/setup.tsx`) fakes `isUserBanned` (not banned) so suites that script `@/db/client` reads are unaffected; ban behavior is tested per test, and the real read in `src/lib/__tests__/user-ban.test.ts`.
  - Not run in this lane (machine memory): `npm run test`, `npm run test:fast`, `npm run build`. Box 8 stays open until the full suite runs.
- Review fixes (2026-12-13): `DELETE /api/workspace/leads/[id]` and `DELETE /api/workspace/messages/attachments` now audit in the same transaction (the attachment's R2 object is removed after commit), so every workspace DELETE writes an `admin_activity_log` row (box 5). `leads`, `messages`, `notes` and `cases` list routes use `parsePagination`. Outbound URL checks also block IPv4-compatible, IPv4-translated, 6to4 and Teredo IPv6 prefixes.

## Deferred

- DNS-rebinding pinning in `src/lib/outbound-url-safety.ts`: resolving then fetching leaves a small window. Closing it needs an undici dispatcher that pins the resolved address, which would be a new direct dependency: it needs `vet-dependency` and owner approval first.
- Collapsing the duplicate `requireCapability()` database reads (ban, role, MFA) within one request. This is a performance concern, not a security one.

- Verified by PR #58 CI (run 49151195242): lint, typecheck, full Vitest suite (389 files) and `next build` passed; empty-DB migration replay passed.
