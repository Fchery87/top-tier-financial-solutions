# AGENTS.md

Read this first. It is the source of truth for how to work in this repo. Keep it under 250 lines and link to `docs/` for anything longer.

Use the nearest AGENTS.md for local conventions. Root boundaries apply throughout the repo.

## What this is

Top Tier Financial Solutions is an internal credit repair CRM for our company, with a staff casework workspace (`/workspace`), configuration under `/workspace/settings` (old `/admin/*` URLs redirect there), and a client collaboration portal (`/portal`). The core differentiators are deterministic CROA/FCRA dispute policy (AI only renders language), per-bureau tradeline analysis, non-destructive item corrections, and services-rendered billing gates.

## Stack

- **Framework:** Next.js 16 (App Router, Turbopack, `src/proxy.ts` replaces the old middleware entry point), React 19, TypeScript (strict)
- **Styling:** Tailwind CSS v4 (utility classes only; only `src/app/globals.css`)
- **Database:** Neon PostgreSQL via `@neondatabase/serverless` WebSocket `Pool` + Drizzle ORM (`db/schema.ts`, `drizzle/`)
- **Auth:** Better Auth (`src/lib/auth.ts`) with TOTP 2FA (`twoFactor`), roles `user`, `staff`, `admin`, `super_admin`
- **Storage & Infra:** Cloudflare R2 (`@aws-sdk/client-s3`), Upstash Redis rate limiting (`@upstash/ratelimit`), Sentry (`@sentry/nextjs`), Pino structured logging
- **AI Providers:** Gemini (`@google/genai`), Anthropic (`@anthropic-ai/sdk`), OpenAI (`openai`) via `src/lib/letter-rendering/provider-adapter.ts`
- **Testing:** Vitest 5 (`jsdom`), Playwright (`e2e/`)

## Map

- `src/app/workspace/` (config under `src/app/workspace/settings/`) -> Staff casework & config UI ([guide](src/app/workspace/AGENTS.md))
- `src/app/portal/` -> Client collaboration portal ([guide](src/app/portal/AGENTS.md))
- `src/app/api/` -> API routes under `/api/workspace/*`, `/api/portal/*`, `/api/cron/*`, `/api/auth/*` ([guide](src/app/api/AGENTS.md))
- `src/components/` -> UI primitives (`src/components/ui/`), workspace (`src/components/workspace/`), portal (`src/components/portal/`) ([guide](src/components/AGENTS.md))
- `src/lib/` -> Domain logic, parsers, letter rendering, auth, encryption, billing ([guide](src/lib/AGENTS.md))
- `db/` -> Drizzle client (`db/client.ts`) and schema (`db/schema.ts`) ([guide](db/AGENTS.md))
- `config/` -> Dispute strategies YAML (`config/dispute-strategies.yaml`)
- `CONTEXT.md` -> Canonical domain glossary and compliance rules (read before changing domain logic)

## Architecture and data

- **UI design** — Preserve Midnight & Brass from `docs/DESIGN-SYSTEM.md` and `docs/brand-spec.md`. Record approved new screen designs in the root DESIGN.md after selection.
- **Layers** — Route handlers (`src/app/api/**/route.ts`) check capability or portal session, validate the body with Zod, call a store, and map errors to generic JSON. Stores (`src/lib/<domain>/store.ts`) hold the Drizzle queries and transactions. Pure policy and rules (`src/lib/client-requests/rules.ts`, `src/lib/dispute-policy-decision.ts`, `src/lib/fcra-clock.ts`) take plain inputs and touch no DB. UI never queries the DB; it calls routes or server loaders (`src/lib/client-workspace/loaders.ts`).
- **Data shapes** — Every table and enum is defined once in `db/schema.ts` (single file); row types are exported from there (`type ClientRequest`) and imported elsewhere via `@/db/schema`. Request schemas live beside their route and are separate from row types. Route responses use snake_case.
- **Schema changes** — Edit `db/schema.ts`, run `npm run db:generate` to emit the next numbered SQL file in `drizzle/` (currently up to `0070`), review the SQL, and apply only to a local or throwaway database. Shipped migrations are never edited.
- **Units and formats** — Money is integer cents (`amountCents`, `setupFee`). Timestamps are `timestamp` without time zone (Drizzle default; write `new Date()`, serialize with `toISOString()`). IDs are `text` from `randomUUID()`.
- **Example to copy** — Trace `src/app/api/workspace/clients/[id]/corrections/route.ts` through `src/lib/report-view/corrections-store.ts` to itemCorrections. Check authorization and masking in `src/__tests__/api/admin/item-corrections.test.ts`.

## Commands

Last run 2026-12-11: `typecheck`, `lint`, `test:fast` (184 files / 1503 tests) and a single-file Vitest run all passed. Commands marked "not run" were not run. There is no format script; ESLint is the only style gate.

Run on Windows NTFS (`C:\Coding-Projects\top-tier-financial-solutions`). Do not move to an exFAT drive.

| Task | Command | Notes |
|---|---|---|
| Install | `npm install` | Standard npm (not run in this session) |
| Run locally | `npm run dev` | Starts Next.js dev server (not run in this session) |
| Type check | `npm run typecheck` | Verified passing (`tsc --noEmit`) |
| Lint | `npm run lint` | Verified passing (`eslint`) |
| Test (one file) | `npx vitest run <path>` | Verified passing |
| Test (fast lane) | `npm run test:fast` | Verified passing (shard 1/2, 184 files / 1503 tests) |
| Test (all) | `npm run test` | Sharded Vitest suite (not run in this session) |
| Test (E2E) | `npm run test:e2e` | Playwright; never point at production `DATABASE_URL` (not run in this session) |
| Build | `npm run build` | Production Next.js build (not run in this session) |
| Full validation | `npm run validate` | Lint + typecheck + test + build (not run in this session) |
| DB generate | `npm run db:generate` | Generates SQL migration in `drizzle/` (not run in this session) |
| DB migrate | `npm run db:migrate` | Applies migrations; owner decision for production (not run in this session) |
| DB migrate (errors shown) | `npm run db:migrate:verbose` | Same journal and bookkeeping; prints the Postgres error `drizzle-kit migrate` can hide. Verified on a Neon branch copy |
| Align FK names | `npm run db:align-fk-names` | Dry run; `-- --apply` renames hand-applied FKs before 0068 (see `docs/DATABASE.md`). Verified on a Neon branch copy |
| Key rotation | `npm run security:rotate-encryption` | Dry run; `-- --execute --run-id <uuid>` rotates field-encrypted columns. Verified on a Neon branch copy |
| Reset MFA | `npm run security:reset-mfa` | Admin MFA recovery script (not run in this session) |

## Conventions

- **Canonical API namespace:** All staff endpoints live under `/api/workspace/*`. `/api/admin/*` is retired (`410 Gone`).
- **Capability auth everywhere:** Every `/api/workspace/*` route enforces `requireCapability()` + `capabilityDeniedResponse()`. Never check raw role strings inline.
- **Portal scoping:** Every `/api/portal/*` route resolves the client by `eq(clients.userId, session.user.id)` and scopes every read/write to that client.
- **Secrets and PII:** Never prefix any secret with `NEXT_PUBLIC_` (client-exposed only). Encrypt PII at rest via `src/lib/encryption.ts` / `src/lib/db-encryption.ts`. Never store credit data or client PII in `localStorage`.
- **Logging and audit:** Server errors must use `logServerEvent()` from `@/lib/server-logger` (never `console.error` or returning raw `error.message` in 500 JSON). Protected reads call `recordSensitiveRead()`.
- **Deterministic policy first (ADR 0001):** Application code decides eligibility, reason codes, claim risk, evidence, and escalation. The LLM only renders letter prose.
- **Original vs. Effective Values:** Staff views and letters read Effective Values (`item_corrections` applied). Deletion matching, reinsertion checks, and billing proof read original parsed values only.
- **Imports & style:** Use `@/` for `src/` imports and `@/db` for database. Use Conventional Commits (`feat:`, `fix:`, `chore:`, `docs:`, `test:`).
- **PowerShell on Windows:** Do not assume `rg`, `find`, or `rm -rf`; use PowerShell cmdlets (`Get-ChildItem`, `Select-String`) or Node scripts.

## Boundaries

Never do these without a human's explicit yes:

- Force-push any branch.
- Merge to main outside the Autopilot authorization below.
- Commit, push, or open a pull request outside the Autopilot authorization below.
- Run migrations, scripts, or E2E setup against production `DATABASE_URL`.
- Edit or delete already-shipped SQL migrations in `drizzle/`.
- Add, remove, or upgrade dependencies without running Shipwright `vet-dependency`.
- Enable `payments_enabled` or relax CROA Compliance Gate / Cancellation Window / billing lock rules.
- Commit `.env*` files, secrets, credentials, or real client credit reports.

## Decisions

Architecture Decision Records live in `docs/adr/`:

- [ADR 0001](docs/adr/0001-ai-renders-deterministic-dispute-policy.md): AI renders deterministic dispute policy
- [ADR 0002](docs/adr/0002-gate-billing-by-services-rendered.md): Gate billing by Services Rendered
- [ADR 0003](docs/adr/0003-fcra-clock-source-of-truth.md): FCRA obsolescence clock source of truth
- [ADR 0004](docs/adr/0004-no-default-direct-disputes-to-furnishers.md): No default direct disputes to furnishers
- [ADR 0005](docs/adr/0005-per-bureau-tradeline-records.md): Per-bureau tradeline records
- [ADR 0006](docs/adr/0006-bill-deletions-per-bureau.md): Bill deletions per bureau
- [ADR 0007](docs/adr/0007-collect-invoices-from-bank-accounts.md): Collect invoices from bank accounts
- [ADR 0008](docs/adr/0008-credit-report-connectors.md): Credit report connectors
- [ADR 0009](docs/adr/0009-mail-dispatch-connectors-and-pdf-packets.md): Mail-dispatch connectors and merged PDF dispute packets
- [ADR 0010](docs/adr/0010-invite-only-portal-single-billing-and-cms-retirement.md): Invite-only portal, single pay-per-deletion billing model, and retirement of legacy CMS and case tables

## Shipwright settings

Follow the full Shipwright workflow from context-file and sharpen through write-spec, cut-tickets, build-ticket or run-lanes, verify-live, review-change, security-pass, ship-it and log-lesson or retro. For work involving data or several tickets, run `design-solution` after `write-spec` and before `cut-tickets`. Record the design in the spec. For changes to permissions, money, personal data, storage, public interfaces or security, get approval on a short plan before implementation and include `security-pass` in review.

- Specs live in: `docs/specs/`
- Tickets live in: `docs/tickets/` (and GitHub Issues for `Fchery87/top-tier-financial-solutions`; see `docs/agents/issue-tracker.md` and `docs/agents/triage-labels.md`)
- Decisions live in: `docs/adr/`
- Glossary: `CONTEXT.md` (see `docs/agents/domain.md`)
- Handoffs and retros: `docs/handoffs/`, `docs/retros/`
- Main branch: `main`
- Sync style: rebase
- Autopilot: on
- Autopilot cap: off
- Parallel lanes: up to 3
- Shipwright version: 0.4.0 <!-- which version of the skills this file matches; upgrade-project.sh updates it -->
- Commits on ticket branches: no <!-- except under the Autopilot authorization below, which covers commits -->
- Check command: `npm run validate`

For new or reshaped screens, use `prototype-ui` before implementation. Honor the approved design. Inherit established patterns or follow a specific brief directly. Explore distinct clickable options when requested or the direction is undecided. Only explore pauses for selection, including in Autopilot. Record the source in the spec or ticket. A new or reshaped screen never takes the no-ticket shortcut for small changes. Apply the modern AAA quality bar. Let the brief, approved brand and audience guide the visual style. Verify changed screens and accessibility with `verify-live` (its UI check).

## Autopilot

"Build the tickets" runs the `autopilot` skill, which merges each ticket's PR once it is green and holds the current rules and limits.
"Pause autopilot" stops it for one build; `Autopilot: off` in the settings turns it off for good.

For a sequential multi-ticket build, start Shipwright `autopilot` by default. Announce the scope first. A single ticket requires an explicit autopilot request. Parallel work uses `run-lanes` with human review.

Starting an autopilot build authorizes commits, pushes to its ticket branches, PR creation, squash merges of eligible tickets and deletion of those branches after confirmed merge. This replaces the previous manual approval requirement only for these steps. Keep all other project boundaries and host protections. Risky changes still require plan approval and a separate merge approval.

Work in dependency order from current main. Run `build-ticket`, `verify-live` as applicable (with its UI check for screen changes), `review-change`, `security-pass` where required and `ship-it`. Mark the ticket done in its PR. Merge only when the latest reviewed commit is current with main and every check passes. Never bypass checks or force-push. If CI is absent, run the full suite on the synced branch immediately before merging and disclose that no CI ran. Verify main and post-merge checks before starting the next ticket.

- "Pause autopilot" stops before the next merge. Leave the PR open. "Resume autopilot" rechecks the gates before continuing.
- "Build these tickets with autopilot off" requires manual merge approval for this run. The next build uses the project default.
- Record the check and observed result for each required criterion in the ticket or PR. Resolve missing checks, unexplained test coverage loss and unverified criteria before merging. Prefer a fresh reviewer for substantive work when authorized and available. Disclose self-review.
- Follow Shipwright's Autopilot recovery instructions. Keep the temporary checkpoint in worktree-local Git metadata. On resume, reconcile it with Git, PRs and checks before repeating any action.
- Stop for blockers, flaky checks, unresolved code conflicts or Shipwright's repair limits (three identical failing pushes, a repeated failure cycle without progress, eight unsuccessful repairs per ticket or about 45 minutes without measurable progress). Commits alone do not reset the timer. Save the build report in the handoffs folder on pause, stop or completion.
- "Roll back the last ticket" invokes `ship-it` (its rollback steps) through a revert PR. Confirm the target and follow the risk gates.

## Shipwright workflow

Work moves through the Shipwright skills. Each skill ends with a `Next:` line naming the step after it.

- **Starting or resuming:** read the tickets' `Status` lines and the newest handoff note first.
- **New feature:** `sharpen`, `write-spec`, `prototype-ui` (screens), `design-solution` (data or several tickets), `cut-tickets`. The plan is committed before any ticket starts.
- **Small change** (a clear bug, or one or two files, and nothing about auth, permissions, money, personal data, stored data, a public interface or security settings): no spec or ticket. Test it where behavior could break, run the check command, read your own diff.
- **One ticket:** `build-ticket`, `review-change`, `ship-it`. **"Build the tickets":** `autopilot`.
- **Broken, cause unknown:** `debug-loop`.
- **The plan is wrong, or something is added mid-build:** change the spec and the remaining tickets (`write-spec`) before more code.
- **Found on the side:** save it as a ticket marked `proposed`.
- **Each ticket gets a fresh session.** After your context is summarized, reload the skill you were using and re-read the ticket.

## Lessons

- Keep this repo on NTFS (`C:`), not exFAT, because Turbopack junctions and Git fsmonitor break on exFAT. (2026-11-25, scope: repo, review: 2027-06-11)
- Always qualify columns and use `FOR UPDATE OF <table>` in raw SQL `LEFT JOIN` locks, and verify queries against real Postgres via `verify-live`, because mocked DB tests hide Postgres `42702` and `0A000` errors. (2026-12-06, scope: repo, review: 2027-06-11)
- Never sanitize user-supplied HTML with regex or interpolate unescaped inputs into `new RegExp()` or HTML report strings, because tag-boundary bypasses (`<svg/onload=...>`) and RegExp metacharacters cause stored XSS and contract tampering. (2026-12-06, scope: repo, review: 2027-06-11)
- Unlink a lane worktree's `node_modules` junction first (PowerShell `(Get-Item <worktree>\node_modules -Force).Delete()` or `cmd /c rmdir <worktree>\node_modules`) and only then run `git worktree remove`, because `git worktree remove --force` deletes through the junction and empties the main checkout's `node_modules` (recover with `npm ci`). (2026-12-13, scope: repo, review: 2027-06-13)
- Check both server enforcement and UI wiring before marking a phase done, because Phases 2 through 4 passed mocked tests while leaving core flows (`service_engagements`, CROA dispute gates, portal `client_cases` fallback) uncallable in real use. (2026-12-06, scope: repo, review: 2027-06-11)
- Never let a migration USE an enum value added by `ALTER TYPE ... ADD VALUE` in an earlier migration of the same unapplied batch, because `drizzle-kit migrate` applies all pending migrations in one transaction and Postgres raises "unsafe use of new enum value"; split such rollouts across separate `db:migrate` runs. (2026-12-14, scope: repo, review: 2027-06-14)
