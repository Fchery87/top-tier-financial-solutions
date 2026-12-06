# Core Library - Agent Development Guide

## Package identity
Server-side domain logic and shared utilities in `src/lib/`: auth and capabilities, field encryption, credit report connectors/parsers/matching, deterministic dispute policy, AI letter rendering and output linting, CROA compliance gates, per-deletion billing, bank payments, and email services.

## Patterns and conventions

### Domain rules
- Read `CONTEXT.md` and `docs/adr/0001` through `0008` before modifying dispute, parsing, or billing logic.
- **Deterministic policy first (ADR 0001):** Keep eligibility, reason codes, claim risk, evidence gates, and escalation rules in pure TypeScript modules. Only send minimal, PII-scrubbed prompts to `src/lib/letter-rendering/provider-adapter.ts`.
- **FCRA clocks (ADR 0003):** Always use `src/lib/fcra-clock.ts` instead of inferring DOFD from `dateReported`.
- **Original vs. Effective Values:** Read Effective Values (`src/lib/report-view/effective-items.ts`) for UI and letters; read original parsed values for deletion matching, reinsertion detection, and billing proof.
- **Parser boundaries:** Keep `credit_accounts.remarks` parser-authored; put completeness metadata in `completenessScore` / `missingFields`.

### Security, logging, and DB access
- Always import DB from `@/db/client` and schema from `@/db/schema`.
- Encrypt all PII and secret settings via `src/lib/encryption.ts` / `src/lib/db-encryption.ts`. Keep `scripts/rotate-encryption-keys.ts` updated when adding encrypted columns.
- Use `logServerEvent()` from `@/lib/server-logger` for all server error logging (never `console.error`). Call `recordSensitiveRead()` on protected reads and fail closed if the audit write fails.
- Do not add new callers to deprecated `src/lib/admin-api.ts` or `src/lib/credit-monitoring-providers.ts`.

## Key directories and files
- Auth & RBAC: `auth.ts`, `auth-options.ts`, `admin-session.ts`, `capabilities.ts`, `mfa.ts`
- Encryption & audit: `encryption.ts`, `db-encryption.ts`, `server-logger.ts`, `sensitive-read-audit.ts`
- Parsing & comparison: `credit-report-connectors/`, `parsers/`, `credit-analysis.ts`, `tradeline-matching.ts`, `cross-bureau-findings.ts`, `item-timeline.ts`, `single-tradeline-checks.ts`, `report-view/`
- Disputes & letters: `dispute-policy-decision.ts`, `high-risk-claim-gate.ts`, `dispute-automation.ts`, `fcra-clock.ts`, `letter-rendering/`, `letter-lint.ts`, `dispute-letter-workflow.ts`, `next-round-store.ts`
- Compliance & billing: `compliance-gate.ts`, `cancellation-window-policy.ts`, `deletion-matching.ts`, `round-invoice.ts`, `payments/`
