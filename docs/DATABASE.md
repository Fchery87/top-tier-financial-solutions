# Database & Migrations

> Updated: 2026-12-26

The application database is **Neon PostgreSQL**, accessed through **Drizzle ORM**. The schema lives in `db/schema.ts`; generated SQL migrations live in `drizzle/` with journal metadata in `drizzle/meta/_journal.json`.

## The workflow

Schema changes follow one path:

```bash
# 1. Edit db/schema.ts
# 2. Generate a migration from the schema diff
npm run db:generate
# 3. Apply pending migrations to the database
npm run db:migrate
```

`db:migrate` is idempotent — it applies only journal entries newer than the last row in `drizzle.__drizzle_migrations` and records each one it runs.

All pending migrations run in one transaction, so a failure leaves the database unchanged. `drizzle-kit migrate` can fail without printing the error (exit code 1 after the spinner). When that happens, run `npm run db:migrate:verbose`: it applies the same journal with drizzle-orm's migrator and prints the Postgres error code, message and failing statement.

## ⚠️ Never run `db:push` / `drizzle-kit push --force`

`drizzle-kit push` diffs `db/schema.ts` directly against the live database and applies the difference. On this project that is **destructive**, for two reasons:

1. **`admin_users` is a leftover table.** It belonged to the Python FastAPI service, which was removed from the repo. The table is intentionally absent from `db/schema.ts`, and it may still hold data. Push proposes `DROP TABLE "admin_users" CASCADE`. With `--force` it would do so without asking. Drop it deliberately in a reviewed migration, never through push.
2. **Cosmetic constraint-name churn.** Part of the schema history was hand-applied SQL, so many constraints carry Postgres default names (`*_fkey`, `*_key`) instead of Drizzle's generated names (`*_fk`, `*_unique`). Push wants to drop and recreate all of them. They are functionally identical — this diff noise is expected and safe to ignore.

If you need to inspect drift, run `npx drizzle-kit push` interactively, read the proposed statements, and answer **no**.

## Migration history repair (July 2026)

The database sat 17 migrations behind the repo (nothing after Dec 2025 had been applied) because `drizzle-kit migrate` failed silently on an internally inconsistent history:

- `0019_dispute_outcomes` was hand-written and hand-applied; the auto-generated `0020` then re-created the same table, so the migrator crashed on its first pending file.
- `0035` packs multiple SQL commands into a single statement block, which Neon's HTTP driver rejects (`cannot insert multiple commands into a prepared statement`).
- `0036` duplicates `0034`/`0035` and carries an out-of-order journal timestamp.

The repair applied `0020`–`0036` statement-by-statement (skipping only already-exists collisions — every pending migration was additive) and backfilled the `drizzle.__drizzle_migrations` bookkeeping. The history is now consistent (journal count == applied count) and `npm run db:migrate` works normally going forward.

### `scripts/repair-drizzle-migrations.mjs`

Marks journal entries as applied **without running their SQL** (`--through=<tag>`, supports `--dry-run`). Use it only when the database already contains a migration's objects (e.g. hand-applied SQL) and the bookkeeping needs to catch up. It does not execute DDL.

## Neon branches and environments

The project is the Neon project **TopTier**. `production` is the default branch, and Vercel production uses it. Local development uses a separate branch (currently `dev`), set in `.env.local`. Never point a local `.env` at `production`. To run a one-off command against production, pass its connection string explicitly for that command, and only with the owner's yes (see AGENTS.md boundaries).

Rehearse every production migration on a fresh branch created from `production` first (`neon branches create --name rehearsal-<n> --parent production`), then delete it.

## Rolling out 0066–0070 (production was at 0065 on 2026-12-19)

Migration `0068` drops and re-adds five foreign keys by their Drizzle names. On databases with hand-applied history, three of them carry Postgres default names (`client_agreements_client_id_fkey`, `disclosure_acknowledgments_agreement_id_fkey`, `invoices_client_id_fkey`), so `0068` fails with `42704 constraint ... does not exist` and the whole batch rolls back. Shipped migrations are never edited. Rename the constraints first; renaming changes no behavior. This applies only to a database at 0065–0067; once 0068 is applied the names are already aligned and the script is a no-op.

Owner-run order, each step against the target `DATABASE_URL`:

1. Take a Neon snapshot of `production` (history retention is short).
2. `npx tsx scripts/enum-precheck.ts`: every count must be understood (see ticket 06's rollout checklist; `dispute_letter_templates` was archived on 2026-12-19).
3. `npm run db:align-fk-names` (dry run), review the plan, then `npm run db:align-fk-names -- --apply`. It matches constraints by table, columns and referenced table, refuses on anything missing or ambiguous, and is idempotent.
4. `npm run db:migrate:verbose`. Expect "Migrations applied: 5".
5. The rotation writes a row only while it still holds the values it read, and reads the row again when someone edited it in between, so no maintenance window is needed. If a row keeps changing the run stops with `failure=rotation_failed`; continue it with `--execute --resume <uuid>`. Run `npm run security:rotate-encryption` (dry run), then `npm run security:rotate-encryption -- --execute --run-id <uuid>`. This encrypts the `consumer_profiles` values that `0066` converted to text. A second dry run must report `rotated=0`.

   Order matters for the columns added after the first run (`original_creditor`, `dispute_outcomes`, `audit_reports`, issue #105: `item_corrections.original_value`/`corrected_value`, sensitive inner fields of `disputes.letter_context_snapshot`, `disputes.letter_content`, `dispute_letter_revisions.content`, `disputes.cited_findings`, `finding_reviews.finding_text` + `finding_text_hash`, `bureau_discrepancies` text/value columns, `inquiry_disputes.creditor_name`, `deletion_charges.match_signals`, and `credit_accounts.remarks`, and issue #120 Part 1: `dispute_letter_revisions.lint_findings`, `fcra_compliance_items.creditor_name`, `invoice_line_items.description`, `consumer_profiles.middle_name`/`address_city`/`address_state`/`address_zip`, `client_notes.content`, `clients.notes`, `messages.content`, `client_feedback.comment`, `negative_items.notes`/`manual_reason`/`disposition_reason`, `disputes.response_notes`/`escalation_reason`, `dispute_outcomes.notes`, `item_corrections.reason`, `deletion_charges.rejection_reason`/`reversal_reason`, `client_identity_documents.notes`/`rejection_reason`, `client_secondary_bureau_freezes.notes`, `invoice_payments.notes`, `client_agreements.cancellation_reason`, and `invoices.description`/`refund_reason`, and Part 2: `credit_accounts.account_number`, `disputes.account_number`, `client_agreements.content`/`signature_data`/`fee_terms_snapshot`, and `letter_approvals.signature_text`, plus clearing retired `dispute_letter_revisions.prompt_used` to `NULL`):
   0. Stop all traffic to the old version first: the app, background workers and cron jobs. Old code cannot save a finding decision once `0076` is applied, and it would show or mail ciphertext the new code writes, so the two versions must never run together. Plan a short maintenance window; do not use a rolling deploy.
   1. Apply migration `0076` (`npm run db:migrate:verbose`). The new code selects `finding_reviews.finding_text_hash` and relies on `finding_reviews_item_text_idx` being partial (`WHERE finding_text_hash IS NULL`) so long encrypted findings do not exceed the Postgres btree index size limit.
   2. Deploy the new code (readers accept both plain and encrypted values), confirm no old instance, worker or cron job is left, then let traffic back in.
   3. Only after step 2 is complete, and with the owner's explicit yes before rotating stored production rows, run `npm run security:rotate-encryption` (dry run), then `npm run security:rotate-encryption -- --execute --run-id <uuid>` to encrypt existing plain rows, backfill `finding_reviews.finding_text_hash`, and clear legacy `dispute_letter_revisions.prompt_used` values to `NULL`.
   4. Run a second dry run (`npm run security:rotate-encryption`) and confirm `rotated=0` (dry runs also authenticate values already under the active key, and stop on a damaged value or an unreadable letter snapshot). Keep all retired keys in `ENCRYPTION_KEYRING` (and `ENCRYPTION_KEY`, if configured) until this verification passes.

   Do not roll the code back past that deploy once it has served traffic: it encrypts every new save at once, before any rotation, and older code shows, prints, and mails ciphertext. Fix forward, or restore the snapshot from step 1.
6. Smoke-check the app: client list, a client's reports and the audit report.

Rehearsed end to end on a production copy on 2026-12-19: 3 renames, 5 migrations, and the rotation rewrote 174 of the 178 values it scanned (the other 4 needed no change); every rerun was a no-op.

## Writing migrations — rules of thumb

- Always create migrations with `db:generate`; avoid hand-written migration files. If one is unavoidable, put **one SQL command per `--> statement-breakpoint` block** (Neon's HTTP driver cannot batch commands).
- Never hand-apply SQL to the database without also recording it (that's how the 2026 drift started).
- Prefer small, additive schema changes over broad rewrites.
- After merging, run `npm run db:migrate` against each environment's `DATABASE_URL`. Do this before (or together with) the deploy that needs it: production auto-deploys `main`, so code that reads a new column fails until its migration runs.
- `tsx` scripts that import app modules marked `server-only` need `--conditions=react-server` (see `security:rotate-encryption`).

## Related storage: Cloudflare R2

Document files (credit reports, dispute evidence, response proofs) are stored in Cloudflare R2 (bucket `top-tier-financial-solutions`) via the S3-compatible client in `src/lib/r2-storage.ts`. R2 has no migration concept — configuration is entirely the four `R2_*` environment variables. If uploads fail, verify credentials with a simple round trip (HeadBucket → Put → signed Get → Delete) before suspecting application code.
