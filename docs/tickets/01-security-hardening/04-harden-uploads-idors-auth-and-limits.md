# 04: Harden uploads, cross-client scoping, SSRF, banned users, audit logs, and rate limits

Spec: [01-security-and-postgres-hardening.md](../../specs/01-security-and-postgres-hardening.md#4-as-the-firm-owner-i-want-uploads-cross-client-boundaries-outbound-llm-calls-banned-users-rate-limits-and-audit-logs-enforced-consistently)
Blocked by: none
Size: medium

## Goal

Enforce consistent boundary security across file uploads, cross-client API routes, outbound LLM endpoints, banned-user sessions, production MFA on sensitive capabilities, sensitive-read/delete auditing, rate limiting, and redirect/cron hygiene.

## Done when

- [ ] `POST /api/workspace/messages/attachments`, `src/lib/client-documents/staff-upload.ts`, `POST /api/workspace/disputes/evidence/upload`, and `POST /api/workspace/clients/[id]/deletion-charges/letter` enforce MIME allowlists and `contentMatchesDeclaredType()`, store files under UUID R2 keys in `src/lib/r2-storage.ts`, and `GET /api/workspace/messages/attachments` serves 60-second signed URLs with `attachmentDisposition()` and safe content types.
- [ ] `GET /api/workspace/clients/[id]/compare-reports` scopes both reports with `eq(creditReports.clientId, clientId)` (returning 404 on mismatch) and calls `recordSensitiveRead()`; `POST /api/workspace/disputes/analyze-items` filters `itemIds` by `clientId` (returning 404 on mismatch).
- [ ] Generic `PUT /api/workspace/settings` rejects any `llm.*` key with HTTP 400; `/api/workspace/settings/llm` and `src/lib/letter-rendering/provider-adapter.ts` reject non-HTTPS, loopback, RFC1918, link-local (`169.254.0.0/16`), and private IPv6 hosts.
- [ ] `requireCapability()`, workspace/admin/portal layouts, and a shared portal session helper query DB `user.banned` / `user.banExpires` (bypassing Better Auth's 5-minute cookie cache) so actively banned users receive 401/403 while expired bans (`banExpires < now`) continue normally; `payments:reveal_bank_details` and `team:manage` enforce TOTP MFA by default when `NODE_ENV === 'production'`.
- [ ] `recordSensitiveRead()` runs on `GET /api/workspace/disputes/[id]` (when `letterContent` is present), `GET /api/workspace/clients/[id]/compare-reports`, and `GET /api/workspace/messages/attachments` (failing closed with 500 on audit write error); all workspace `DELETE` endpoints write an `admin_activity_log` row.
- [ ] `rateLimited(sensitiveLimiter)` guards `disputes/generate-letter`, `disputes/[id]/letter/rewrite`, `settings/llm/test`, `credit-reports/[id]/parse`, `portal/bank-authorization`, `payments/collect`, and `payments/attempts/[attemptId]/draft`; `rateLimited(uploadLimiter)` guards `clients/[id]/documents` and `deletion-charges/letter`.
- [ ] Shared pagination helper clamps `limit` to `1..100` (`clients`, `agreements`, `billing`, `tasks`); shared `src/lib/cron-auth.ts` uses `crypto.timingSafeEqual` across all cron routes; `isInternalPath()` rejects `/\` backslash paths; `src/proxy.ts` matches exact audit-report paths and derives HTTPS redirect host from `NEXT_PUBLIC_APP_URL`.
- [ ] Tests cover each unhappy path (bad MIME/magic bytes, cross-client IDs, SSRF URLs, active vs expired ban, 429 rate limits, invalid `limit`), and the full check suite passes.

## Notes

- Verify `src/lib/r2-storage.ts` still supports existing tests after switching to UUID object keys.
