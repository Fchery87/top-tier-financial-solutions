# AGENTS.md

Read this first. It is the source of truth for how to work in this repo. Keep it under 250 lines and link to `docs/` for anything longer.

## What this is

Top Tier Financial Solutions is an internal credit repair CRM for our company, with a staff casework workspace (`/workspace`), configuration routes (`/admin`, consolidating into `/workspace/settings`), and a client collaboration portal (`/portal`). The core differentiators are deterministic CROA/FCRA dispute policy (AI only renders language), per-bureau tradeline analysis, non-destructive item corrections, and services-rendered billing gates.

## Stack

- **Framework:** Next.js 16 (App Router, Turbopack, `src/proxy.ts` replaces `middleware.ts`), React 19, TypeScript (strict)
- **Styling:** Tailwind CSS v4 (utility classes only; only `src/app/globals.css`)
- **Database:** Neon PostgreSQL via `@neondatabase/serverless` WebSocket `Pool` + Drizzle ORM (`db/schema.ts`, `drizzle/`)
- **Auth:** Better Auth (`src/lib/auth.ts`) with TOTP 2FA (`twoFactor`), roles `user`, `staff`, `admin`, `super_admin`
- **Storage & Infra:** Cloudflare R2 (`@aws-sdk/client-s3`), Upstash Redis rate limiting (`@upstash/ratelimit`), Sentry (`@sentry/nextjs`), Pino structured logging
- **AI Providers:** Gemini (`@google/genai`), Anthropic (`@anthropic-ai/sdk`), OpenAI (`openai`) via `src/lib/letter-rendering/provider-adapter.ts`
- **Testing:** Vitest 5 (`jsdom`), Playwright (`e2e/`)

## Map

- `src/app/workspace/` and `src/app/admin/` -> Staff casework & config UI ([guide](src/app/workspace/AGENTS.md))
- `src/app/portal/` -> Client collaboration portal ([guide](src/app/portal/AGENTS.md))
- `src/app/api/` -> API routes under `/api/workspace/*`, `/api/portal/*`, `/api/cron/*`, `/api/auth/*` ([guide](src/app/api/AGENTS.md))
- `src/components/` -> UI primitives (`ui/`), workspace (`workspace/`), portal (`portal/`) ([guide](src/components/AGENTS.md))
- `src/lib/` -> Domain logic, parsers, letter rendering, auth, encryption, billing ([guide](src/lib/AGENTS.md))
- `db/` -> Drizzle client (`db/client.ts`) and schema (`db/schema.ts`) ([guide](db/AGENTS.md))
- `config/` -> Dispute strategies YAML (`config/dispute-strategies.yaml`)
- `CONTEXT.md` -> Canonical domain glossary and compliance rules (read before changing domain logic)

## Commands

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
| Key rotation | `npm run security:rotate-encryption` | Rotates field-encrypted columns (not run in this session) |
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

- Force-push any branch or merge to `main` outside the Autopilot authorization below.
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
- **UI design** — Preserve Midnight & Brass from `docs/DESIGN-SYSTEM.md` and `docs/brand-spec.md`. Record approved new screen designs in the root DESIGN.md after selection.
- Autopilot: on
- Autopilot cap: off
- Parallel lanes: up to 3

For new or reshaped screens, use `prototype-ui` before implementation. Honor the approved design. Inherit established patterns or follow a specific brief directly. Explore distinct clickable options when requested or the direction is undecided. Only explore pauses for selection, including in Autopilot. Record the source in the spec or ticket. Apply the modern AAA quality bar. Let the brief, approved brand and audience guide the visual style. Verify changed screens and accessibility with `ui-check`.

## Autopilot

For a sequential multi-ticket build, start Shipwright `autopilot` by default. Announce the scope first. A single ticket requires an explicit autopilot request. Parallel work uses `run-lanes` with human review.

Starting an autopilot build authorizes commits, pushes to its ticket branches, PR creation, squash merges of eligible tickets and deletion of those branches after confirmed merge. This replaces the previous manual approval requirement only for these steps. Keep all other project boundaries and host protections. Risky changes still require plan approval and a separate merge approval.

Work in dependency order from current main. Run `build-ticket`, `verify-live` as applicable, `ui-check` for screen changes, `review-change`, `security-pass` where required and `ship-it`. Mark the ticket done in its PR. Merge only when the latest reviewed commit is current with main and every check passes. Never bypass checks or force-push. If CI is absent, run the full suite on the synced branch immediately before merging and disclose that no CI ran. Verify main and post-merge checks before starting the next ticket.

- "Pause autopilot" stops before the next merge. Leave the PR open. "Resume autopilot" rechecks the gates before continuing.
- "Build these tickets with autopilot off" requires manual merge approval for this run. The next build uses the project default.
- Record the check and observed result for each required criterion in the ticket or PR. Resolve missing checks, unexplained test coverage loss and unverified criteria before merging. Prefer a fresh reviewer for substantive work when authorized and available. Disclose self-review.
- Follow Shipwright's Autopilot recovery instructions. Keep the temporary checkpoint in worktree-local Git metadata. On resume, reconcile it with Git, PRs and checks before repeating any action.
- Stop for blockers, flaky checks, unresolved code conflicts or Shipwright's repair limits (three identical failing pushes, a repeated failure cycle without progress, eight unsuccessful repairs per ticket or about 45 minutes without measurable progress). Commits alone do not reset the timer. Save the build report in the handoffs folder on pause, stop or completion.
- "Roll back the last ticket" invokes `rollback` through a revert PR. Confirm the target and follow the risk gates.

## Lessons

- Keep this repo on NTFS (`C:`), not exFAT, because Turbopack junctions and Git fsmonitor break on exFAT. (2026-11-25)
- Always qualify columns and use `FOR UPDATE OF <table>` in raw SQL `LEFT JOIN` locks, and verify queries against real Postgres via `verify-live`, because mocked DB tests hide Postgres `42702` and `0A000` errors. (2026-12-06)
- Never sanitize user-supplied HTML with regex or interpolate unescaped inputs into `new RegExp()` or HTML report strings, because tag-boundary bypasses (`<svg/onload=...>`) and RegExp metacharacters cause stored XSS and contract tampering. (2026-12-06)
- Check both server enforcement and UI wiring before marking a phase done, because Phases 2 through 4 passed mocked tests while leaving core flows (`service_engagements`, CROA dispute gates, portal `client_cases` fallback) uncallable in real use. (2026-12-06)
