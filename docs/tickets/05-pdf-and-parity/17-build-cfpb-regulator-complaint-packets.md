# 17: Build structured CFPB Regulator Complaint packets

Spec: [05-pdf-packets-mail-connector-and-dispute-parity.md](../../specs/05-pdf-packets-mail-connector-and-dispute-parity.md#2-as-an-operator-i-want-cfpb-escalations-to-generate-a-structured-regulator-complaint-packet-instead-of-a-generic-dispute-letter)
Blocked by: 16
Size: small

## Goal

Replace the broken generic-creditor letter emitted for `targetRecipient: 'cfpb'` with a real CFPB Regulator Complaint packet containing a structured portal-ready narrative, chronological prior CRA dispute timeline, unresolved Objective Findings, and a merged evidence PDF.

## Done when

- [x] When `targetRecipient === 'cfpb'` and `cfpb-eligibility.ts` passes (45+ days elapsed or post-response CRA predecessor verified), `POST /api/workspace/disputes/[id]/cfpb-packet` (and escalation generation) generates a structured CFPB Complaint Packet JSON + copyable narrative summary, chronological table of prior CRA dispute dates/tracking numbers/outcomes, and quoted unresolved Objective Findings.
  - Evidence: `dispute-cfpb-packet.test.ts`, `dispute-cfpb-packet-routes.test.ts` and `dispute-cfpb-generate-letter.test.ts`; `cfpb-earlier-disputes.test.ts` keeps complaints out of the history.
- [x] `GET /api/workspace/disputes/[id]/cfpb-packet/pdf` calls `recordSensitiveRead()` and merges the complaint summary, prior dispute letters, delivery proofs, and uploaded bureau response documents into one downloadable PDF attachment bundle.
  - Evidence: `dispute-cfpb-packet-routes.test.ts` "renders the evidence bundle as a PDF" and "audits every record read"; `cfpb-packets/pdf.test.ts`.
- [x] Unhappy path handled: requesting a CFPB packet for an item that fails `cfpb-eligibility.ts` returns HTTP 409 explaining the missing predecessor step (no generic creditor letter is ever generated for `cfpb`).
  - Evidence: `dispute-cfpb-packet.test.ts` "returns a structured 409 when the predecessor is not eligible".
- [x] Staff UI displays the CFPB Complaint Packet view (copyable narrative + chronology + "Download Evidence Bundle PDF") whenever a dispute has `targetRecipient === 'cfpb'`.
  - Evidence: `CfpbComplaintPacket.tsx`, shown by `DisputeDetailPanel.tsx`. Not recorded as checked in a browser.
- [x] Tests cover eligibility 409 refusal, narrative/timeline accuracy, merged PDF assembly, and `recordSensitiveRead()`, and the full check suite passes.
  - Evidence: the tests above. CI runs the full suite and the build, green on `main` at `460c924`.

## Notes

- Fixes `src/lib/ai-letter-generator.ts:171-176` where `cfpb` previously fell through to `${creditorName}\nCredit Dispute Department`.
