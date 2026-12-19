# 13: Unify dispute creation/submission service with CROA gates, Effective Value account numbers, and engagement linking

Spec: [04-dispute-engine-croa-fcra.md](../../specs/04-dispute-engine-croa-fcra.md#1-as-the-firm-owner-i-want-croa-compliance-gate-the-3-day-cancellation-window-and-first-dispute-package-submitted-enforced-on-every-dispute-submission)
Blocked by: 01, 07, 10
Size: medium

## Goal

Consolidate the four divergent dispute creation/submission paths (`POST /disputes`, `generate-letter`, `quick-redispute`, `dispute-escalation-runner`) behind one canonical domain service that enforces CROA Compliance Gate and Cancellation Window on every send, auto-records `first_dispute_package_submitted`, prints real Effective Value account numbers instead of UUID tails, propagates `service_engagement_id`, and decrypts `creditorName` on read.

## Done when

- [ ] `src/lib/disputes/create-and-submit.ts` provides unified `createDisputeDraft()` and `submitDispute()` functions called by `POST /api/workspace/disputes`, `POST /api/workspace/disputes/generate-letter`, `POST /api/workspace/disputes/[id]/quick-redispute`, `PUT /api/workspace/disputes/[id]`, and `src/lib/dispute-escalation-runner.ts`.
- [ ] `submitDispute()` enforces `evaluateComplianceGateAction('submit_dispute')` and `evaluateCancellationWindowAction('submit_dispute')` and refuses with HTTP 409 listing unmet blockers when the engagement is missing, closed/cancelled, uncleared, or inside the 3-business-day Cancellation Window; internal draft creation remains permitted during the Cancellation Window.
- [ ] `POST /api/workspace/disputes` rejects direct `status: 'sent'` or `sentAt` on creation with HTTP 400.
- [ ] On the first cleared dispute of an engagement transitioning to `sent` with Submission Tracking, `submitDispute()` idempotently inserts a `first_dispute_package_submitted` `services_rendered_events` row transactionally.
- [ ] Every letter generation path resolves `accountNumber` from the DB Effective Value (`credit_accounts.account_number` plus live `item_corrections`) — zero occurrences of `item.id?.slice(-4)` or `negativeItem?.id?.slice(-4)` remain anywhere in `src/` — and persists `disputes.service_engagement_id` (wiring round letters into Phase 1 automatic deletion detection).
- [ ] `dispute-policy-decision.ts` derives `targetRecipient` from strategy/methodology (`bureau`, `furnisher`, `collector`, `cfpb`) rather than hardcoding `'bureau'`, and `DisputesTab` sends the chosen `targetRecipient`.
- [ ] `GET /api/workspace/clients/[id]/held-findings`, `GET /api/workspace/disputes/[id]`, and `GET /api/workspace/results` decrypt `creditorName` before returning JSON.
- [ ] Tests cover CROA gate 409, Cancellation Window 409 (while allowing drafts), automatic `first_dispute_package_submitted`, real account numbers, `service_engagement_id` billing handoff, and decrypted `creditorName`, and the full check suite passes.

## Notes

- Verify `quick-redispute` also passes linked `newFacts` enclosures to letter rendering.
- Ticket 09 (CodeRabbit 8) already refuses marking a dispute sent/submitted, or creating one already sent, with no `serviceEngagementId` (409 `ENGAGEMENT_REQUIRED`) and requires the engagement to be the client's own and active (`engagementNotActiveResponse` with `clientId`). Here: fold that into `submitDispute()` with the full gate and Cancellation Window checks, and validate engagement ownership when any dispute (including drafts) is created, since draft creation still stores whatever `serviceEngagementId` is sent.
