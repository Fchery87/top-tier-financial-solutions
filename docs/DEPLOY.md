# Deploy

The live app is the Next.js process. The database is Neon Postgres. Files are in Cloudflare R2. The FastAPI process under `api/` is not part of this deploy.

## Platform

Pin production to one Vercel project and one Neon database.

- Production tracks `main`.
- Staging is a second Vercel environment pointed at a separate Neon branch. Do not point staging at the production database.
- `NEXT_PUBLIC_APP_URL` on each environment is that environment's own URL.
- Set `CRON_SECRET`, `ENCRYPTION_KEY`, `BETTER_AUTH_SECRET`, `DATABASE_URL`, and the R2 and AI keys in the Vercel environment. Do not commit them.

## Release

1. `npm run validate` on the commit you intend to ship.
2. Apply pending Drizzle migrations to the staging database and smoke sign-in, a client read, and a letter read.
3. Promote that same commit to production. Apply the same migrations to the production database before the new deployment serves traffic.
4. Do not run `npm run db:push` against production. Generate a migration and apply that file.

## Rollback

Vercel keeps the previous deployment. If the new deployment fails sign-in or a client read, promote the previous deployment from the Vercel dashboard.

Roll back the deployment before you consider rolling back a migration. A migration that already wrote data is not safe to reverse from the dashboard. Restore the Neon branch for that database instead, then redeploy the matching commit.

## Cron checks

These routes reject any request whose `Authorization` header is not `Bearer $CRON_SECRET`.

- `POST /api/cron/dispute-escalations`
- `POST /api/cron/nudge-stalled-clients`
- `POST /api/cron/purge-stale-subscribers` (daily is plenty)
- `POST /api/cron/client-reminders` (daily, morning in the business's time zone)

Schedule all of them from Vercel cron or an external scheduler. A missed run is a failed check. Confirm each route returned 200 in the last interval after a production deploy. The escalation route also writes its failure into the last-run setting when the job throws.

### Stale newsletter signups

`purge-stale-subscribers` cleans up newsletter signups that never confirmed (double opt-in). Rows still `pending` 30 days after their last activity are deleted, unless they were previously unsubscribed: those go back to `unsubscribed` so the opt-out is never lost. The response reports `deleted` and `restored_to_unsubscribed`. Active and unsubscribed subscribers are never touched. Until it is scheduled, stale rows simply accumulate; nothing breaks.

### Client request reminders

`client-reminders` works through open client requests (unsigned agreement, missing document, re-import). It emails a reminder on days 2, 5 and 10 after the request opened, at most one per run, and 3 days after the third reminder it creates a high-priority staff task for the client's assigned staff member and marks the request escalated. Clients who turned email off get no reminders; their requests escalate on day 2. Before acting, it closes requests that no longer apply: a signature request with no pending agreement left is cancelled, and a document or credit report request already met is fulfilled. The response reports `reminded`, `escalated`, `opened` and `failed`.

Reminders go out through the `request_reminder` automation rule. Seed the "Request Reminder" template and create an active automation rule for `request_reminder` before scheduling the route. Without one, every due reminder is counted as `failed`, nothing is sent, and the same reminder is retried the next day, so those requests never escalate. A run that keeps reporting `failed` needs attention.
