# First release checklist

Work through this once, before the first real client. [DEPLOY.md](DEPLOY.md) covers how each release is shipped, and [DATABASE.md](DATABASE.md) covers migrations. Tick a line only after you have seen it work.

## Database (owner's yes needed for each step)

- [ ] Take a Neon snapshot of `production`.
- [ ] Stop the old version first if it is running anywhere: the app, workers and cron jobs. The old and new versions must not run together once `0076` is applied.
- [x] Rehearse migrations `0071` to `0076` on a fresh branch made from `production`, then apply them with `npm run db:migrate:verbose`. Done on 2026-12-26. The code on `main` needs all six.
- [ ] After the new code is serving traffic, dry-run and then run `npm run security:rotate-encryption`. A second dry run must report `rotated=0`. Order matters: see [DATABASE.md](DATABASE.md).
- [ ] Do not roll the code back past that deploy once it has served traffic: new saves are encrypted at once, and older code cannot read them. Fix forward or restore the snapshot.
- [ ] Regenerate the four draft disputes in production, or delete them. Their wording is older than the current letter rules.

## Settings on the host

- [ ] The host accepts request bodies a little over 10 MB. Reports, evidence, bureau letters and portal documents (up to 10 MB each) go through the app server, not straight to storage. Staff can also send up to 20 evidence files in one upload (about 200 MB at most). If the host's limit is lower than that, tell staff to upload large files one at a time.
- [ ] The host can send responses well over 64 MB. A dispute packet holds up to 64 MB of enclosures, plus the letters and the PDF itself, so allow about 100 MB. Downloading smaller rounds helps only while each letter with its enclosures fits the host's limit, so do not pick a host whose limit is below your largest single letter packet.
- [ ] `DATABASE_URL` points at the Neon `production` branch. Staging has its own branch.
- [ ] `ENCRYPTION_KEY` (or the keyring) is the same one that encrypted the current data. A new key makes the stored client data unreadable. Keep a copy in a password manager.
- [ ] `BETTER_AUTH_SECRET`, `BETTER_AUTH_BASE_URL` and `NEXT_PUBLIC_APP_URL` are set for that environment.
- [ ] The four `R2_*` values are set. Upload a document and download it again.
- [ ] `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are set. Without them the app refuses to start in production.
- [ ] `RESEND_API_KEY` or `SENDGRID_API_KEY` is set, with an `EMAIL_FROM` that provider accepts. Sending through `SMTP_HOST` is not built, so SMTP settings alone send no email.
- [ ] `COMPANY_NAME` and `COMPANY_EMAIL` are set. `COMPANY_ADDRESS` and `COMPANY_PHONE` are optional env fallbacks; normally enter them in Settings -> Company Details.
- [ ] `CRON_SECRET` is set, and each of the three cron routes in `vercel.json` returned 200.
- [ ] `SENTRY_DSN` and `NEXT_PUBLIC_SENTRY_DSN` are set. Trigger one test error and check that it shows no client data.
- [ ] An AI key is set only if staff will use AI letters. Templates need none.

## Business setup

- [ ] The first super admin exists (`npm run security:bootstrap-super-admin` on an empty database), has two-step sign-in on, and has saved the backup codes. A second person knows how to run `npm run security:reset-mfa`.
- [ ] `BOOTSTRAP_SUPER_ADMIN_TOKEN` and its password are removed from the host afterwards.
- [ ] Company address and phone number are entered under Settings -> Company Details (required before sending agreements).
- [ ] The price list is entered under Fee Schedules. Online payments stay off until the owner decides to turn them on.
- [ ] The agreement template is reviewed and active before the first client signs.
- [ ] Saved agreement templates that still contain the date-of-birth or SSN placeholders are refused at sending and must be updated, and agreements sent before this release with unfilled text must be cancelled and sent again.
- [ ] The "Request Reminder" email template is active. Without it, open requests go straight to staff.
- [ ] Creditor and collector addresses are entered for the companies you expect to write to.

## Counsel review before the first real mailing

- [ ] The six bureau letters, the company letters and the freeze and opt-out letters.
- [ ] The service agreement, including the CFPB address it prints.
- [ ] The names and addresses of SageStream and CoreLogic Teletrack. Two different SageStream addresses are in circulation.
- [ ] Which specialty agencies accept freeze and opt-out requests by mail at the listed address.
- [ ] How the 30-day window after a collection notice is counted.

## Smoke test on a preview deployment

Use a throwaway Neon branch and invented data.

- [ ] Sign in with two-step sign-in. Open a client, a report and a letter.
- [ ] Import a credit report as HTML and as PDF. PDF import relies on a native package (`@napi-rs/canvas`) that must load on the host.
- [ ] Download a dispute packet for a client whose name has an accent. The accent must print, which shows the font file was deployed.
- [ ] Take one invented client from agreement to a sent letter, a recorded result and a draft invoice.
- [ ] Sign in as each staff role and as a client. Check that each sees only what it should.

## Known limits

- SmartCredit import has never been run on a real report.
- Letters are printed and mailed by hand. No mail provider is connected.
