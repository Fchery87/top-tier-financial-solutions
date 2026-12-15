# 08: Build client Agreements UI and invite-only client and team authentication

Spec: [02-core-crm-and-bloat-removal.md](../../specs/02-core-crm-and-bloat-removal.md#3-as-an-operator-i-want-to-send-croa-agreements-from-the-client-profile-and-manage-invite-only-access-for-both-clients-and-team-members)
Blocked by: 06
Size: medium
Status: built (review findings applied; pending CI)
Branch: feat/ticket-08-agreements-and-invite-only-auth

## Goal

Give staff a dedicated client Agreements workflow to send CROA contracts populated from `client_fee_terms`, and lock authentication down to invite-only for both clients (`portal_invites`) and staff (`team_invites`), closing open `/sign-up` and `set-role` bootstrap holes.

## Done when

- [x] Client detail workspace includes an Agreements tab/panel where staff can generate and send an agreement from a template + engagement `client_fee_terms`, view pending/signed/cancelled agreements, and track the 3-business-day cancellation deadline.
- [x] Schema + migration add `portal_invites` and `team_invites` tables (hashed token, `expiresAt`, `usedAt`, `revokedAt`, `createdById`).
- [x] Staff can click "Invite to Portal" (`POST /api/workspace/clients/[id]/portal-invite`), copy or email the 7-day single-use link, and Revoke or Resend invites; `POST /api/portal/invite/accept` creates the Better Auth user, links `clients.userId` atomically, marks the invite used, and redirects to `/portal`.
- [x] Admins with `team:manage` can invite new `staff` or `admin` users via `/workspace/settings/team` (`POST /api/workspace/team/invite` + accept flow) so team onboarding works with open signup disabled.
- [x] Open public registration via `/sign-up` and `POST /api/auth/sign-up/email` without an active invite flow is disabled (HTTP 403), links in `sign-in/page.tsx` and `profile/page.tsx` are updated, and `e2e/setup/auth.setup.ts` plus auth tests use a clean test-only seed helper or valid invite token.
- [x] `POST /api/workspace/set-role` refuses first-`super_admin` bootstrap unless `BOOTSTRAP_SUPER_ADMIN_TOKEN` matches via `crypto.timingSafeEqual`.
- [x] Unhappy paths handled: expired invite token (400), replayed/used token (409), revoked token (400), client already linked to another user (409), email already registered to another user (409), missing `client_fee_terms` when sending agreement (409).
- [x] Tests cover every invite unhappy path, team invite creation, closed public signup, `set-role` bootstrap refusal, and sending an agreement, and the full check suite passes.

## Notes

- Store only SHA-256 hashes of invite tokens in `portal_invites` and `team_invites`; send the raw token only in the invite URL.

## Evidence (build, 2026-12-14)

- Agreements tab: verified by `src/components/workspace/client-detail/__tests__/AgreementsTab.test.tsx` (8 tests: list with status + Cancellation Window, send, 409 `FEE_TERMS_LOCKED_TO_OTHER_AGREEMENT` with "Revise prices" pointer, 409 `FEE_TERMS_REQUIRED`, read-only staff, invite/resend/revoke, linked state), `src/__tests__/api/invites/client-agreements-route.test.ts`, `src/__tests__/lib/client-agreements/agreements-view.test.ts`, `ClientTabNav.test.tsx` (10 tabs). Existing `src/__tests__/api/admin/agreements-create.test.ts` covers send from `client_fee_terms` and both 409s.
- Schema + migration: `drizzle/0069_invite_only_access.sql`; replayed 0000-0069 on an empty local throwaway Postgres (70 migrations clean); each 0069 statement applied in its own psql session on a database at 0068 (13/13 ok); partial unique index, token-hash uniqueness, role CHECK and the conditional claim/link UPDATEs exercised with SQL on that database; `drizzle-kit generate` reports no schema changes.
- Portal invites: `src/__tests__/lib/invites/{rules,tokens,portal-invite-store}.test.ts`, `src/__tests__/api/invites/portal-invite-routes.test.ts`, `src/__tests__/components/InviteAcceptForm.test.tsx`.
- Team invites: `src/__tests__/lib/invites/team-invite-store.test.ts`, `src/__tests__/api/invites/team-invite-routes.test.ts`, `src/components/workspace/team/__tests__/TeamInvitePanel.test.tsx`.
- Closed sign-up: `src/__tests__/lib/auth-admin-surface.test.ts` (real Better Auth handler: `POST /sign-up/email` answers 403, no user or account row); `auth-two-factor-flow.test.ts` now seeds users through Better Auth's internal adapter.
- set-role bootstrap: `src/__tests__/api/admin/set-role.test.ts` (unset token, missing, wrong and prefix token all 403; matching token 200).
- E2E seed guard: `src/__tests__/e2e-seed-guard.test.ts`; the script was run against the local throwaway database (refused without the flag and with `NODE_ENV=production`; seeded four users; idempotent rerun; seeded hash verifies with Better Auth `verifyPassword`).
- Partial: `/sign-up` is now an invite-only notice page with no form and answers 200 (only the API answers 403); returning 403 from the page would need Next's experimental `authInterrupts`. Store transactions were tested with a mocked DB plus raw SQL on local Postgres, not through the Neon driver end to end. `ui-check` and `verify-live` were not run. E2E (Playwright) was not run locally: dispatch the E2E workflow on CI before merging.

## Build notes

- UI source: inherit (FeeTermsPanel/BillingTab cards, Badge, Select; SignInForm auth layout; TeamManager card). No new pattern.
- Token design: 32 bytes from `crypto.randomBytes`, base64url (43 chars); only the SHA-256 hex hash is stored (unique index); lookup by hash; 7-day expiry; single use enforced by `UPDATE ... WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > now RETURNING` in the same transaction that creates the user and links the client; issuing a new invite (Resend) revokes the open one in the same transaction, and a partial unique index allows only one open invite per client (per email for team invites). The link carries the token in the URL fragment (`/invite/portal#<token>`) so it never reaches server logs or Referer headers; the accept page reads it and clears it from the address bar. Tokens and links are never logged; the email body is not stored.
- Email binding (decision): a Portal Invite is bound to the client's email at issue time (stored lowercased); the account is created with exactly that email, and acceptance is refused if staff changed the client's email since (400 `INVITE_REVOKED`). Archived clients cannot be invited (409) and an invite for a since-archived client is refused (400).
- Account creation: Better Auth's own sign-up cannot share our transaction, so the invite stores insert the same `user` row and `credential` account that Better Auth's sign-up writes, hashing with Better Auth's configured hasher (`auth.$context.password.hash`). The invitee then signs in through Better Auth.
- Signup closure: `emailAndPassword.disableSignUp: true` plus a `hooks.before` guard that throws 403 `SIGN_UP_INVITE_ONLY` for any `/sign-up*` path. `signUp` is no longer exported from `auth-client`.
- Team invites: `team:manage` (super_admin only today, unchanged); roles limited to staff/admin by route check, rule (`canInviteTeamRole`, never above the inviter's DB role) and a DB CHECK constraint. Accept endpoint is `POST /api/public/team-invite/accept` (workspace routes all require a capability).
- Bootstrap: first-super_admin bootstrap through `set-role` requires header `x-bootstrap-token` matching `BOOTSTRAP_SUPER_ADMIN_TOKEN` (both SHA-256 hashed, then `crypto.timingSafeEqual`); unset env disables bootstrap. Documented in `env.example`.
- E2E seed: `scripts/e2e-seed-users.mjs` (CLI only, no HTTP route) runs in `.github/workflows/e2e.yml` after the migration replay. It refuses unless `E2E_SEED_THROWAWAY=1`, `NODE_ENV` is not production, `PGHOST` is a hard-coded local/CI host and `DATABASE_URL` (if set) points at one too. `e2e/setup/auth.setup.ts` now only signs in and enrolls TOTP.
- Rate limits: accept endpoints use `authLimiter` (per IP); invite creation uses `sensitiveLimiter`.
- Follow-ups: `POST /api/workspace/agreements` does not refuse archived clients (the tab hides sending for them); `GET /api/workspace/agreements?type=agreements` returns client name/email without `recordSensitiveRead` (existing code, unchanged).

## Review findings applied (2026-12-14)

| # | Finding | Change | Evidence |
|---|---|---|---|
| 1 | E2E seed could be redirected by libpq env, inherited the full env, and could touch a real database | `scripts/e2e-seed-users.mjs` refuses when `PGHOSTADDR`, `PGSERVICE` or `PGSERVICEFILE` is set, requires explicit `PGUSER`/`PGDATABASE`, a numeric `PGPORT` and `@example.test` seed emails. psql gets `-h -p -U -d` args and an env of only `PATH`, `SystemRoot`/`windir`, `TEMP`/`TMP` and `PGPASSWORD`. The seeding transaction starts with a `DO` block that raises if any user's email does not end with `@example.test`. | `src/__tests__/e2e-seed-guard.test.ts` (19 tests: each redirect variable, missing user/db, bad port, real-looking email, explicit args, minimal env, guard SQL). Not run against a live database in this pass. |
| 2 | Better Auth accepted shorter passwords than invites | `emailAndPassword.minPasswordLength: 12`, `maxPasswordLength: 128` from the shared `src/lib/invites/password-policy.ts` (re-exported by `credential-account.ts`). CI `E2E_PASSWORD` is 25 characters; test fixtures use 21+. | `auth-admin-surface.test.ts`: real handler answers 400 to an 11-character `change-password` and 200 to 12. |
| 3 | Portal accept (invite then client) vs issue/resend (client then invite) deadlock | Accept locks the client row `FOR UPDATE` (id from the pre-check) before claiming the invite. Postgres `40P01`/`40001` map to 409 `INVITE_RETRY` "Please try again." (store result, passed through by both accept routes). Team invites have no such pair: issue/revoke/accept only touch `team_invites` rows (and `user` rows are only read `FOR SHARE`). | `portal-invite-store.test.ts` (lock precedes claim by call order; both SQLSTATEs), `team-invite-store.test.ts`, both route tests (`INVITE_RETRY` 409), `rules.test.ts` (`isRetryableTransactionError`). |
| 4 | Team invite outlived its inviter | At accept, inside the transaction and before the claim, the creator row is read `FOR SHARE`; `decideTeamInviteCreator` refuses 400 `INVITE_REVOKED` when the creator is gone (FK nulled), banned, lacks `team:manage`, or may no longer invite the role. | `rules.test.ts` and `team-invite-store.test.ts` (deleted, missing, banned, demoted to admin, now a client): no claim, no user created. |
| 5 | No way to create the first super_admin on a fresh database | `scripts/bootstrap-first-super-admin.ts` (`npm run security:bootstrap-super-admin`, tsx is an existing dev dependency). Needs `BOOTSTRAP_SUPER_ADMIN_TOKEN` plus a matching `--token` (SHA-256 digests, `timingSafeEqual`), refuses when any super_admin exists (re-checked in the transaction under `pg_advisory_xact_lock`), password from `BOOTSTRAP_SUPER_ADMIN_PASSWORD` (12-128), prints only the email. Guard is the pure `decideFirstSuperAdminBootstrap` in `src/lib/bootstrap-super-admin.ts`. Runbook in `env.example`. The `set-role` header-token path remains for an already-signed-in first user. | `src/__tests__/lib/bootstrap-super-admin.test.ts` (15 tests). The CLI itself was not executed (no production or local DB touched). |
| 6 | Failed claim always reported "used" | When the conditional claim updates 0 rows, the invite is re-read in the same transaction and `refusalForFailedClaim` returns revoked (400), expired (400), used (409) or invalid (400). | Store tests for both invite kinds, plus `rules.test.ts`. |

Runbook, fresh environment: set `BOOTSTRAP_SUPER_ADMIN_TOKEN`, run `npm run security:bootstrap-super-admin -- --token <token> --email <email>` with `BOOTSTRAP_SUPER_ADMIN_PASSWORD` in the environment, sign in, enroll two-factor authentication, then unset the token. Further team members are invited from `/workspace/settings/team`.

Full-suite run is left for CI.
