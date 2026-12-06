# Spec: Dispute Engine, CROA/FCRA Enforcement, and Workflow Unification

Status: agreed
Related: [CONTEXT.md](../../CONTEXT.md), [ADR 0001](../adr/0001-ai-renders-deterministic-dispute-policy.md), [ADR 0003](../adr/0003-fcra-clock-source-of-truth.md), [ADR 0004](../adr/0004-no-default-direct-disputes-to-furnishers.md), [ADR 0005](../adr/0005-per-bureau-tradeline-records.md), [ADR 0006](../adr/0006-bill-deletions-per-bureau.md)

## Problem

While the policy modules in `src/lib/` are strong, four divergent dispute creation paths (`POST /disputes`, `generate-letter`, `quick-redispute`, and `dispute-escalation-runner`) bypass critical rules: CROA Compliance Gate and the 3-day Cancellation Window are never checked before dispute submission; letters print random database UUID tails as consumer account numbers; the output linter (`lintGeneratedLetter`) only warns instead of blocking AI-hallucinated high-risk claims (`not mine`, `fraud`) and ADR 0004 direct-dispute violations; round letters omit `serviceEngagementId` (hiding them from automatic per-deletion billing); 45-day AnnualCreditReport disputes auto-escalate 10 days early; historical late payments on current accounts trigger false Metro 2 violations; bulk submission hardcodes `online` and duplicates one tracking number across all bureaus; evidence packets created in Dispute Detail never link to `item_kind`/`item_id`; staff have no "Mark as Sent" UI outside the wizard; and `recordLibraryOutcome` subtracts 1 from `successCount` on every non-deletion.

## Goal

Unify all dispute creation and submission behind one deterministic domain service that enforces CROA gates, uses real Effective Value account numbers and findings, blocks unsafe LLM output, tracks deadlines and `First Dispute Package Submitted` accurately, and wires every round letter cleanly into per-deletion billing.

## User stories and acceptance criteria

### 1. As the firm owner, I want CROA Compliance Gate, the 3-day Cancellation Window, and `First Dispute Package Submitted` enforced on every dispute submission.

- Given an engagement that has not cleared all Compliance Gate checks, is still inside the 3-business-day Cancellation Window, is `closed`/`cancelled`, or is missing altogether, when staff attempts to mark a dispute `sent` or `submitted` via any route (`POST /disputes`, `PUT /disputes/[id]`, bulk submit, or escalation runner), then the server calls `evaluateComplianceGateAction('submit_dispute')` and `evaluateCancellationWindowAction('submit_dispute')` and refuses with HTTP 409 listing the unmet blockers.
- Given a `POST /api/workspace/disputes` request with `status: 'sent'` or `sentAt`, when submitted, then creation rejects direct `sent` creation with HTTP 400 (all disputes start as `draft`/`ready` and move to `sent` only through the gated submission path).
- Given an engagement inside the Cancellation Window, when staff prepares draft letters internally, then drafting succeeds (`draft` status) while external submission remains blocked (`CONTEXT.md`).
- Given the first dispute of a cleared engagement moving to `sent` with Submission Tracking recorded, when saved transactionally, then the server idempotently records a `first_dispute_package_submitted` `services_rendered_events` row (`CONTEXT.md`, ADR 0002/0006) so compliant billing unlocks automatically.

### 2. As an operator, I want every generated dispute letter to use real Effective Value account numbers, full per-item findings, and a blocking safety linter.

- Given a dispute generated from any path (wizard, quick-redispute, client DisputesTab, escalation runner), when the letter renders, then `accountNumber` comes from the DB Effective Value (`credit_accounts.account_number` plus live `item_corrections`), never from `negativeItem.id.slice(-4)` (UUID suffix), and `disputes.service_engagement_id` is always populated so Phase 1 deletion detection sees every round letter.
- Given a combined bureau letter in wizard AI mode, when generated, then each bureau's letter receives only findings belonging to items on that bureau (never cross-contaminating violations from other items/bureaus), uses DB Effective Values instead of raw client-supplied `disputeItems`, and runs `assessMedicalDebt` (emitting voluntary bureau-policy findings only; `stateFindings` remain gated on `counselReviewed === true`) and `fcra-clock.ts` consistently across all paths.
- Given an LLM rendering an ordinary verification dispute that outputs `"not mine"`, `"never opened"`, `"fraudulent"`, `"never late"`, `"unauthorized inquiry"`, or (on a Direct Dispute) demands furnisher investigation under `FCRA § 623(a)(8)` / `15 U.S.C. § 1681s-2(a)(8)`, when `lintGeneratedLetter()` runs, then `lintResult.blocked === true`, `assertLetterLint` retries at most once with lint feedback, falls back to the deterministic template (`generation_source: 'template_fallback'`), and returns HTTP 422 `LETTER_LINT_BLOCKED` if even fallback fails linting.
- Given a dispute where `creditorName` is encrypted in Postgres, when returned by `GET /api/workspace/clients/[id]/held-findings`, `GET /api/workspace/disputes/[id]`, or `GET /api/workspace/results`, then `creditorName` is decrypted before leaving the API.
- Given dead ADR-0001-violating LLM Metro 2 functions (`ai-letter-generator.ts:991-1369`), dead `letter_approvals` auto-insert on GET, and duplicate reason-code registries, when cleaned up, then one canonical reason-code registry drives YAML, wizard presets, linter, and prompts, and `config/dispute-strategies.yaml` matches `EMBEDDED_STRATEGIES_CONFIG`.

### 3. As an operator, I want accurate FCRA 30/45-day clocks, legally accurate Metro 2 checks, and truthful analytics.

- Given a dispute created from a report marked `is_annual_disclosure = true` (AnnualCreditReport), when `calculateDisputeDeadlines` computes deadlines, then `responseDeadline` is 45 days and `escalationReadyAt` is 50 days (preventing premature escalation on day 35); ordinary bureau disputes remain 30 days (escalation at 35 days).
- Given a Round 1 bureau dispute with outcome `no_response`, when `buildEscalationPlan` computes the next step, then it recommends `demand_deletion` for missed statutory deadline (matching `config/dispute-strategies.yaml`), not Method of Verification (`FCRA § 611(a)(7)` applies only after a reinvestigation concludes).
- Given an account with `accountStatus = 'current'` and historical 30/60/90 codes in its 24-month payment history, when analyzed, then it is NOT flagged as a Metro 2 `status_inconsistency` false positive.
- Given `analyze-items` and `auto-select`, when run, then `paymentHistoryGrid` is passed to analyzers, `triage` passes real `accountNumber` for duplicate detection, and `auto-select` only selects items with genuine objective findings or derogatory criteria (not unconditionally 100% of items).
- Given a non-deletion outcome (`verified`, `updated`, `no_response`, `frivolous`) recorded on a letter template, when `recordLibraryOutcome` updates `dispute_letter_library`, then it uses `calculateEffectivenessTransition` and never decrements `successCount` on a first-time non-deletion.
- Given `GET /api/workspace/results`, when called, then it requires `disputes:read` (not `content:read`), computes `success_rate` over the same cohort so it never exceeds 100%, and `GET /api/workspace/disputes/[id]/letter` parses array `lint_findings` properly.

### 4. As an operator, I want reliable submission tracking, evidence packet linking, and "Mark as Sent" controls everywhere disputes are managed.

- Given staff submitting a multi-bureau round in the wizard, when entering USPS/certified tracking, then each bureau (`transunion`, `experian`, `equifax`) captures its own `submissionMethod`, `submissionRecipient` (actual bureau name), `sentAt` (persisted cleanly without dropping `submissionDate`), and individual `trackingNumber`.
- Given a `draft` or `ready` dispute on `/workspace/disputes` or `DisputeDetailPanel`, when staff clicks "Mark as Sent", then a modal captures method, sent date, and tracking number, checks CROA gates, sets `sentAt`, records `first_dispute_package_submitted` when applicable, and advances the linked `dispute_cycle` to `sent`.
- Given staff attaching an evidence packet in `EvidencePacketPanel`, when submitted, then `item_kind` and `item_id` are sent so high-risk gates and `loadNewFacts` recognize the packet immediately.
- Given staff logging a dispute outcome via `PUT /api/workspace/disputes/[id]`, when called repeatedly with the same outcome, then it updates idempotently without inserting duplicate `dispute_outcomes` rows, refuses `reasonCodes` mutation or hard-delete after `sentAt`, and updates `disputes/discrepancies` so `account_missing` is not treated as a cross-bureau mismatch (`CONTEXT.md:214`).
- Given no LLM key configured when staff clicks AI Rewrite, then `/letter/rewrite` returns HTTP 503 with a clear notice instead of saving a duplicate unchanged revision.

## Test seams

- **Domain unit tests:** `lintGeneratedLetter()`, `dispute-automation.ts` (30 vs 45 day + `no_response`), `medical-dispute-rules.ts` (`counselReviewed` gate), `letter-library-effectiveness.ts`, `ai-letter-generator.ts` (historical late on current account), unified `createDisputeDraft()` / `submitDispute()` service.
- **API & live Postgres tests:** CROA gate + Cancellation Window 409 refusal on submit, automatic `first_dispute_package_submitted` recording, real Effective Value account number rendering, `serviceEngagementId` propagation into `runPostImportBilling` deletion detection, idempotent outcome logging.

## Decisions that constrain the build

- Consolidate `POST /disputes`, `generate-letter`, `quick-redispute`, and `dispute-escalation-runner` onto one shared server-side domain pipeline (`src/lib/disputes/create-and-submit.ts`) so policy, findings, Effective Values, engagement IDs, and CROA gates cannot drift again.
- `dispute-policy-decision.ts` derives `targetRecipient` from actual strategy/methodology (`bureau`, `furnisher`, `collector`, `cfpb`) rather than hardcoding `'bureau'`.
- `disputes.sentAt` is the single canonical submission timestamp (API input `submissionDate` normalizes into `sentAt`).
- Preserve `CONTEXT.md` rule: `dispute_cycles` rounds above 3 still require explicit staff selection rather than silent clamping.

## Out of scope

- Physical PDF merging, mail API connectors, CFPB complaint packet formatting, Round-0 personal info/secondary bureaus, and creditor address book (covered in Spec 05).

## Open questions

- None; all legal and operational behaviors are already governed by `CONTEXT.md` and ADRs 0001 through 0006.
