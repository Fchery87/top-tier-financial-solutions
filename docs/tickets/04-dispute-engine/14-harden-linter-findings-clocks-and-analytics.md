# 14: Harden blocking output linter, per-bureau findings, 45-day FCRA clock, Metro 2 rules, and analytics

Spec: [04-dispute-engine-croa-fcra.md](../../specs/04-dispute-engine-croa-fcra.md#3-as-an-operator-i-want-accurate-fcra-3045-day-clocks-legally-accurate-metro-2-checks-and-truthful-analytics)
Blocked by: 13
Size: medium

## Goal

Make `lintGeneratedLetter` block unsafe LLM upgrades and ADR 0004 violations deterministically, fix per-bureau finding scoping and medical debt gating, unify reason-code registries, fix 45-day AnnualCreditReport clocks and Metro 2 false positives, and repair effectiveness/results analytics.

## Done when

- [ ] `lintGeneratedLetter()` (`src/lib/letter-lint.ts`) upgrades unapproved ownership denials (`not mine`, `never opened`, `fraudulent`), unapproved `never_late`/`unauthorized_inquiry` claims, and ADR 0004 Direct Dispute investigation demands (`FCRA § 623(a)(8)` / `15 U.S.C. § 1681s-2(a)(8)`) to `severity: 'block'`; `assertLetterLint` retries at most once with lint feedback, falls back to deterministic template (`generation_source: 'template_fallback'`), and returns HTTP 422 `LETTER_LINT_BLOCKED` if fallback also fails.
- [ ] Combined bureau letters in wizard AI mode receive only findings for items on that bureau, read DB Effective Values (not raw client `disputeItems`), and run `assessMedicalDebt` (with `stateFindings` gated on `counselReviewed === true` so unverified NY/NJ/CT statutes are never auto-asserted) plus `fcra-clock.ts` consistently across all paths.
- [ ] Deleted dead ADR-0001-violating LLM Metro 2 functions (`ai-letter-generator.ts:991-1369`) and GET-mutating `letter_approvals` auto-insert in `src/app/api/portal/letters/route.ts`; unified reason-code registries and synced `config/dispute-strategies.yaml` with `EMBEDDED_STRATEGIES_CONFIG`.
- [ ] `calculateDisputeDeadlines` assigns 45-day `responseDeadline` / 50-day `escalationReadyAt` for disputes tied to `is_annual_disclosure = true` reports (keeping 30/35 days for ordinary reports), and `buildEscalationPlan` routes Round 1 `no_response` to `demand_deletion` (matching YAML) instead of Method of Verification.
- [ ] `ai-letter-generator.ts` stops flagging current accounts (`accountStatus === 'current'`) with historical 30/60/90 payment codes as Metro 2 `status_inconsistency`.
- [ ] `analyze-items` and `auto-select` pass `paymentHistoryGrid`, `triage` passes real `accountNumber`, and `auto-select` selects only items with genuine objective findings or derogatory status (not unconditionally 100% via fallback `verification_required`).
- [ ] `recordLibraryOutcome` uses `calculateEffectivenessTransition` (never decrementing `successCount` on first non-deletion); `GET /api/workspace/results` enforces `disputes:read` and computes `success_rate <= 100%` over one cohort; `GET /api/workspace/disputes/[id]/letter` parses array `lint_findings` cleanly.
- [ ] Tests cover blocking lint retry/fallback/422, `counselReviewed` medical gate, 45-day clock, `no_response -> demand_deletion`, historical-late current account, `recordLibraryOutcome`, and `GET /results`, and the full check suite passes.

## Notes

- Also remove dead `confidenceThreshold` / `analysisAggressiveness` no-op controls in `StepConfigure.tsx` if they have no policy effect.
