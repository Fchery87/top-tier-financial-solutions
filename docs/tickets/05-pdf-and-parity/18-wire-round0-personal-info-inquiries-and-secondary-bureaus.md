# 18: Wire Round-0 personal info, hard inquiry, and 7 secondary bureau workflows into dispute tracking

Spec: [05-pdf-packets-mail-connector-and-dispute-parity.md](../../specs/05-pdf-packets-mail-connector-and-dispute-parity.md#3-as-an-operator-i-want-round-0-personal-info-suppression-hard-inquiry-disputes-and-secondary-bureau-workflows-integrated-cleanly-into-dispute-tracking)
Blocked by: 11, 12, 13
Size: medium

## Goal

Bring Round-0 personal info suppression, hard inquiry challenges, and all 7 secondary consumer reporting agencies into the canonical dispute cycle, response tracking, and results reporting workflows.

## Done when

- [x] Migration adds `disputes.item_kind` (`tradeline`, `personal_info`, `inquiry`, `secondary_bureau`) and `disputes.item_id`, plus a `client_secondary_bureau_freezes` table (tracking freeze/opt-out status and dates per agency).
- [x] `POST /api/workspace/dispute-cycles` accepts typed item selections (`tradeline`, `personal_info`, `inquiry`, `secondary_bureau`) with strict client-ownership checks per table, and Round-0 disputes appear in `/workspace/disputes`, `DisputesTab`, `quick-redispute`, and response logging.
- [x] `config/dispute-strategies.yaml` defines canonical mailing addresses for all 7 secondary bureaus (`lexisnexis`, `innovis`, `sagestream`, `ars`, `corelogic`, `chexsystems`, `ews`) as the single source of truth, consumed by letter rendering, wizard utilities, and settings.
- [ ] Client workspace exposes a Secondary Bureaus freeze/opt-out and dispute checklist generating accurate freeze/opt-out or factual dispute letters, and `/workspace/disputes`, `next-round.ts`, `dispute-wizard-utils.ts`, and `GET /api/workspace/results` support all 10 agencies (big 3 + 7 secondary) without big-3-only hardcoding.
- [x] Unhappy path handled: attempting to enroll another client's `personal_info_disputes` or `inquiry_disputes` ID into a cycle returns HTTP 400/404; selecting an unknown bureau ID returns HTTP 400.
- [x] Tests cover typed Round-0 cycle enrollment, client-scoping refusal, all 7 secondary bureau address resolutions, and results aggregation, and the full check suite passes.
  - Evidence: `dispute-cycles.test.ts`, `bureau-addresses.test.ts`, and `typed-dispute-workflow.test.ts`, including "counts and names them all" for the results page. CI runs the full suite and the build, green on `main` at `460c924`.

## Notes

- Keep `disputes.negative_item_id` populated for `item_kind === 'tradeline'` so existing per-deletion billing queries remain unchanged.
- Known limitation: a high-risk claim on a `secondary_bureau` dispute stays blocked. `evidence_packet_item_kind` has no `secondary_bureau` value, so no confirmed packet can match a secondary-bureau item and the claim gate refuses (it fails closed). The evidence-packets route accepts `item_kind: 'secondary_bureau'` for a known bureau id but attaches the packet to the dispute only. Linking a packet to a secondary-bureau item needs a migration (`ALTER TYPE evidence_packet_item_kind ADD VALUE 'secondary_bureau'`), which is out of scope until a secondary-bureau claim is needed.
- Item kinds use the `typed-dispute-items` vocabulary (`personal_info`) everywhere in code. `evidence_packets.item_kind` still stores the legacy `personal`, converted at the boundary by `toStoredPacketItemKind` / `fromStoredPacketItemKind`; requests may still send `personal`.
- Secondary Bureaus checklist (audit batch D2): design mode INHERIT. Source: the card, row and state patterns of `ChecklistCards.tsx` and `GateCheckRow.tsx` under `docs/DESIGN-SYSTEM.md`; it sits in the client Disputes tab. Freeze and opt-out letters are fixed templates (`src/lib/secondary-bureau-letters.ts`, no AI, no statute) behind the same capabilities, audit, Compliance Gate and Cancellation Window as a final dispute packet.
- Single source of truth verified (2026-12-25): `config/dispute-strategies.yaml` (and its generated fallback `src/lib/dispute-strategies-embedded.ts`) defines all 7 secondary bureau addresses, with no other copy in production code. Consumers verified: (1) letter rendering and mail dispatch (`src/lib/bureau-address.ts` -> `build-dispute-letter-prompt.ts`, `build-multi-item-dispute-letter-prompt.ts`, `ai-letter-generator.ts`, `mail-dispatch/store.ts`, `generate-letter/route.ts`, `quick-redispute/route.ts`, plus `secondary-bureau-letters.ts` via `getSecondaryBureau()`), (2) wizard utilities (`src/lib/dispute-wizard-utils.ts` and `src/components/workspace/dispute-wizard/types.ts` use `SECONDARY_BUREAU_IDS` matching `getAllSecondaryBureaus()`, and letter generation resolves the mailing address server-side via `bureauMailingAddress`), and (3) settings (`src/app/workspace/settings/creditor-addresses/page.tsx` calls `getAllSecondaryBureaus()` on the server and renders `SecondaryBureauAddresses`).
- Unticked (2026-12-22; updated 2026-12-25): the checklist offers an opt-out letter only for LexisNexis and Innovis, because the wording (prescreened offers and marketing) is not confirmed for the other five (`opt_out_letter` in `config/dispute-strategies.yaml`).
