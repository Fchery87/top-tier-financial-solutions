# 08: Build client Agreements UI and invite-only client and team authentication

Spec: [02-core-crm-and-bloat-removal.md](../../specs/02-core-crm-and-bloat-removal.md#3-as-an-operator-i-want-to-send-croa-agreements-from-the-client-profile-and-manage-invite-only-access-for-both-clients-and-team-members)
Blocked by: 06
Size: medium

## Goal

Give staff a dedicated client Agreements workflow to send CROA contracts populated from `client_fee_terms`, and lock authentication down to invite-only for both clients (`portal_invites`) and staff (`team_invites`), closing open `/sign-up` and `set-role` bootstrap holes.

## Done when

- [ ] Client detail workspace includes an Agreements tab/panel where staff can generate and send an agreement from a template + engagement `client_fee_terms`, view pending/signed/cancelled agreements, and track the 3-business-day cancellation deadline.
- [ ] Schema + migration add `portal_invites` and `team_invites` tables (hashed token, `expiresAt`, `usedAt`, `revokedAt`, `createdById`).
- [ ] Staff can click "Invite to Portal" (`POST /api/workspace/clients/[id]/portal-invite`), copy or email the 7-day single-use link, and Revoke or Resend invites; `POST /api/portal/invite/accept` creates the Better Auth user, links `clients.userId` atomically, marks the invite used, and redirects to `/portal`.
- [ ] Admins with `team:manage` can invite new `staff` or `admin` users via `/workspace/settings/team` (`POST /api/workspace/team/invite` + accept flow) so team onboarding works with open signup disabled.
- [ ] Open public registration via `/sign-up` and `POST /api/auth/sign-up/email` without an active invite flow is disabled (HTTP 403), links in `sign-in/page.tsx` and `profile/page.tsx` are updated, and `e2e/setup/auth.setup.ts` plus auth tests use a clean test-only seed helper or valid invite token.
- [ ] `POST /api/workspace/set-role` refuses first-`super_admin` bootstrap unless `BOOTSTRAP_SUPER_ADMIN_TOKEN` matches via `crypto.timingSafeEqual`.
- [ ] Unhappy paths handled: expired invite token (400), replayed/used token (409), revoked token (400), client already linked to another user (409), email already registered to another user (409), missing `client_fee_terms` when sending agreement (409).
- [ ] Tests cover every invite unhappy path, team invite creation, closed public signup, `set-role` bootstrap refusal, and sending an agreement, and the full check suite passes.

## Notes

- Store only SHA-256 hashes of invite tokens in `portal_invites` and `team_invites`; send the raw token only in the invite URL.
